"""Exercise the packaged Breeze server on loopback. Device discovery needs no model.
BREEZE_MODEL supplies an optional GGUF, BREEZE_REFERENCE its optional reference clip.
"""
from array import array
import http.client
import json
import math
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import unittest

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / 'tools/release'))
import build_components  # noqa: E402

MODEL = Path(os.environ.get('BREEZE_MODEL')
             or str(REPO / '.local/cache/breeze-runtimes/breeze-tts-2-cpp/models/breeze-tts-2-q8_0.gguf'))
REFERENCE = Path(os.environ.get('BREEZE_REFERENCE')
                 or str(REPO / '.local/inputs/breeze-si-finetune/参考音频.wav'))
REFERENCE_TEXT = '嗯，可你沉睡的这十年，除了几个来公干的家伙，我几乎没让其他人进来过。'
# One line of --list-devices: type, name, description, free/total memory.
DEVICE_LINE = re.compile(r'^(CPU|GPU|iGPU|ACCEL|META)\s+\S+\s+.*\([\d.]+/[\d.]+ GiB free\)$')
BUILDS = {'darwin': build_components.breeze_server_macos, 'win32': build_components.breeze_server_windows}
NOT_BUILT = 'Breeze server builds are available on macOS and Windows only'
# The server's log: "backend: MTL0, sample rate: 24000" once loaded, "N frames in M flushes, ..." after each generation.
BACKEND = re.compile(r'^backend: ([^,]+),', re.M)
FLUSHES = re.compile(r'^\s*\d+ frames in (\d+) flushes', re.M)
GPU_BACKENDS = {'darwin': 'MTL', 'win32': 'Vulkan'}


def server_binary():
    return BUILDS[sys.platform]()


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def form(fields, files):
    """(body, content type) of a multipart/form-data request with fields {name: text} and files {name: (file name,
    bytes)}."""
    boundary = secrets.token_hex(16)
    parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'.encode() + value.encode() + b'\r\n'
             for name, value in fields.items()]
    parts += [f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; filename="{filename}"\r\n'
              'Content-Type: application/octet-stream\r\n\r\n'.encode() + data + b'\r\n'
              for name, (filename, data) in files.items()]
    return b''.join(parts) + f'--{boundary}--\r\n'.encode(), 'multipart/form-data; boundary=' + boundary


class Server:
    """breeze-server on MODEL with a token, its stdout and stderr in a log file."""

    def __init__(self, test, *args):
        tmp = tempfile.TemporaryDirectory()
        test.addClassCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.port, self.token = free_port(), secrets.token_urlsafe(24)
        self.log = self.dir / 'server.log'
        with self.log.open('wb') as out:
            self.proc = subprocess.Popen(
                [str(server_binary()), str(MODEL), '--host', '127.0.0.1', '--port', str(self.port), '--ws-port', '-1',
                 '--split-chars', '0', '--parallel', '1', '--token', self.token, *args],
                stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, cwd=self.dir)
        test.addClassCleanup(self.stop)

    def output(self):
        return self.log.read_bytes().decode('utf-8', 'replace')

    def request(self, method, path, token=None, body=None, content_type=None):
        """(status, headers, body) of one request; token None sends no Authorization header."""
        headers = {'Authorization': 'Bearer ' + token} if token is not None else {}
        if content_type: headers['Content-Type'] = content_type
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=180)
        try:
            conn.request(method, path, body=body, headers=headers)
            reply = conn.getresponse()
            return reply.status, {k.lower(): v for k, v in reply.getheaders()}, reply.read()
        finally:
            conn.close()

    def wait_loaded(self, limit=300):
        deadline = time.monotonic() + limit
        while True:
            if self.proc.poll() is not None:
                raise AssertionError(self.output()[-3000:])
            try:
                status, _, body = self.request('GET', '/health', self.token)
                if status == 200 and json.loads(body)['loaded']: return
            except OSError:
                pass
            if time.monotonic() >= deadline:
                raise AssertionError('breeze-server never loaded its model:\n' + self.output()[-3000:])
            time.sleep(0.5)

    def stop(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(15)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(15)


@unittest.skipUnless(sys.platform in BUILDS, NOT_BUILT)
class ListDevicesTest(unittest.TestCase):
    def test_lists_each_device_on_its_own_line_and_exits_0(self):
        done = subprocess.run([str(server_binary()), '--list-devices'], stdin=subprocess.DEVNULL, capture_output=True,
                              timeout=120)
        out = done.stdout.decode('utf-8', 'replace')
        self.assertEqual(done.returncode, 0, done.stderr.decode('utf-8', 'replace')[-3000:])
        lines = out.splitlines()
        self.assertTrue(lines, 'no device listed')
        for line in lines: self.assertRegex(line, DEVICE_LINE)


@unittest.skipUnless(sys.platform in BUILDS, NOT_BUILT)
@unittest.skipUnless(MODEL.is_file(), f'Breeze server requires a model at {MODEL}')
class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = Server(cls)
        cls.server.wait_loaded()

    def speak(self, text):
        """(status, headers, PCM) of one plain clone of REFERENCE saying text."""
        body, content_type = form({'text': text, 'instruction': '', 'ref_text': REFERENCE_TEXT, 'seed': '7'},
                                  {'ref_audio': ('reference.wav', REFERENCE.read_bytes())})
        return self.server.request('POST', '/v1/audio/speech', self.server.token, body, content_type)

    def test_every_route_answers_401_without_the_token(self):
        body, content_type = form({'text': '你好。'}, {})
        for token in (None, 'wrong', ''):
            with self.subTest(token=token):
                self.assertEqual(self.server.request('GET', '/health', token)[0], 401)
                self.assertEqual(self.server.request('POST', '/v1/audio/speech', token, body, content_type)[0], 401)
                self.assertEqual(self.server.request('POST', '/v1/unload', token)[0], 401)
                self.assertEqual(self.server.request('GET', '/v1/voices', token)[0], 401)
        status, _, health = self.server.request('GET', '/health', self.server.token)
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(health)['loaded'], 'an unauthorized /v1/unload unloaded the model')

    @unittest.skipUnless(REFERENCE.is_file(), f'Speech test requires a reference clip at {REFERENCE}')
    def test_a_clone_line_with_an_empty_instruction_is_speech(self):
        # http.client raises IncompleteRead unless the chunked response ends with its last chunk.
        status, headers, pcm = self.speak('今天的风有点大，记得多穿一件衣服。')
        self.assertEqual(status, 200, pcm[:300])
        self.assertEqual((headers['x-sample-rate'], headers['x-sample-format']), ('24000', 's16le'))
        self.assertEqual(len(pcm) % 2, 0)
        samples = array('h', pcm)
        self.assertGreater(len(samples), 24000, 'under a second of audio')
        self.assertGreater(max(map(abs, samples)), 1000, 'silence')


@unittest.skipUnless(sys.platform in BUILDS, NOT_BUILT)
@unittest.skipUnless(MODEL.is_file(), f'Breeze server requires a model at {MODEL}')
@unittest.skipUnless(REFERENCE.is_file(), f'Speech test requires a reference clip at {REFERENCE}')
class StreamTest(unittest.TestCase):
    def speak(self, *args):
        """(PCM, vocoder flushes, ggml backend) of one line from a server started with args, which is stopped after it."""
        server = Server(self, *args)
        server.wait_loaded()
        body, content_type = form({'text': '管理员，今天的工作都做完了吗？要不要休息一下。', 'instruction': '',
                                   'ref_text': REFERENCE_TEXT, 'seed': '7'},
                                  {'ref_audio': ('reference.wav', REFERENCE.read_bytes())})
        status, _, pcm = server.request('POST', '/v1/audio/speech', server.token, body, content_type)
        server.stop()
        self.assertEqual(status, 200, pcm[:300])
        out = server.output()
        # The warm-up's summary comes first; the request's is the last.
        return array('h', pcm), int(FLUSHES.findall(out)[-1]), BACKEND.search(out)[1]

    def test_streamed_speech_is_the_line_decoded_whole(self):
        # The vocoder carries its state across a stream's growing chunks; an op the GPU sums wrong shows at the chunk
        # seams as clicks, tens of dB above the speech in the 10 ms after a seam.
        # --chunk-max caps --chunk-first, so the whole line needs both.
        whole, whole_flushes, backend = self.speak('--chunk-first', '2000', '--chunk-max', '2000')
        streamed, flushes, _ = self.speak()
        self.assertTrue(backend.startswith(GPU_BACKENDS[sys.platform]), backend)
        self.assertEqual(whole_flushes, 1)
        self.assertGreater(flushes, 1)
        self.assertEqual(len(streamed), len(whole))
        error = [(a - b) ** 2 for a, b in zip(streamed, whole)]
        speech = [b * b for b in whole]
        self.assertGreater(10 * math.log10(sum(speech) / max(sum(error), 1)), 30)
        floor = sum(speech) / len(speech) * 240 / 1000  # a 10 ms window 30 dB under the line's mean counts as that
        worst = max((sum(error[i:i + 240]) / max(sum(speech[i:i + 240]), floor), i) for i in range(0, len(whole), 240))
        self.assertLess(worst[0], 1, f'the error outweighs the speech at {worst[1] / 24000:.2f} s')


@unittest.skipUnless(sys.platform in BUILDS, NOT_BUILT)
@unittest.skipUnless(MODEL.is_file(), f'Breeze server requires a model at {MODEL}')
class ParentExitTest(unittest.TestCase):
    def test_exits_once_its_parent_is_gone(self):
        parent = subprocess.Popen([sys.executable, '-I', '-c', 'import time; time.sleep(600)'])
        self.addCleanup(parent.wait)
        self.addCleanup(parent.kill)
        server = Server(self, '--parent-pid', str(parent.pid), '--cpu', '--no-warmup')
        server.wait_loaded()
        parent.kill()
        parent.wait()
        gone = time.monotonic()
        try:
            code = server.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.fail(f'breeze-server still running {time.monotonic() - gone:.1f} s after its parent exited')
        self.assertEqual(code, 0, server.output()[-3000:])


if __name__ == '__main__':
    unittest.main()
