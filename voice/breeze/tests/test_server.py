"""breeze-server with our patches: --list-devices, --token on every route, --parent-pid, the progress bar kept out of a
log file, and one plain clone line (instruction="") on Metal or Vulkan.

breeze-server is what voice/breeze/build_mac.sh (macOS) or build_windows.py (Windows) builds from the current
lock.json, kept in .local/cache/breeze-build/ under the sha256 of lock.json and that script (built on first use). The
model is BREEZE_MODEL, else the Q8_0 GGUF of the local Breeze runtime; the reference clip is BREEZE_REFERENCE, else the
local shipped reference. Both are read in place. macOS and Windows only; the tests that need the model or the
clip skip without them.
"""
from array import array
import hashlib
import http.client
import json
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
HERE = REPO / 'voice/breeze'
CACHE = REPO / '.local/cache/breeze-build/server'
MODEL = Path(os.environ.get('BREEZE_MODEL')
             or '/Users/taijial/Endfield/.local/cache/breeze-runtimes/breeze-tts-2-cpp/models/breeze-tts-2-q8_0.gguf')
REFERENCE = Path(os.environ.get('BREEZE_REFERENCE')
                 or '/Users/taijial/Endfield/.local/inputs/breeze-si-finetune/参考音频.wav')
REFERENCE_TEXT = '嗯，可你沉睡的这十年，除了几个来公干的家伙，我几乎没让其他人进来过。'
# One line of --list-devices: type, name, description, free/total memory.
DEVICE_LINE = re.compile(r'^(CPU|GPU|iGPU|ACCEL|META)\s+\S+\s+.*\([\d.]+/[\d.]+ GiB free\)$')
# Per platform: the build script, what runs it (its output directory last), the cache's platform and the program's name.
BUILDS = {'darwin': ('build_mac.sh', ['bash'], 'macos-arm64', 'breeze-server'),
          'win32': ('build_windows.py', [sys.executable, '-I'], 'windows-x64', 'breeze-server.exe')}
NOT_BUILT = 'breeze-server is built by build_mac.sh on macOS and build_windows.py on Windows only'


def server_binary():
    """breeze-server as this platform's build script builds it, kept in CACHE under the sha256 of lock.json (which pins
    every patch) and of the script: it builds again only when one of them changes."""
    script, command, platform, name = BUILDS[sys.platform]
    key = hashlib.sha256(b''.join(hashlib.sha256((HERE / source).read_bytes()).digest()
                                  for source in ('lock.json', script))).hexdigest()
    built = CACHE / (platform + '-' + key[:16]) / name
    if not built.is_file():
        CACHE.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='.build-', dir=CACHE) as temporary:
            subprocess.run([*command, str(HERE / script), temporary], check=True)
            built.parent.mkdir(exist_ok=True)
            os.replace(Path(temporary) / name, built)
    return built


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
        # Bytes first: read_text would turn each \r into \n.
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
            assert self.proc.poll() is None, self.output()[-3000:]
            try:
                status, _, body = self.request('GET', '/health', self.token)
                if status == 200 and json.loads(body)['loaded']: return
            except OSError:
                pass
            assert time.monotonic() < deadline, 'breeze-server never loaded its model:\n' + self.output()[-3000:]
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
class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not MODEL.is_file(): raise unittest.SkipTest(f'no model at {MODEL}')
        cls.server = Server(cls)
        cls.server.wait_loaded()

    def speak(self, text):
        """(status, headers, PCM) of one plain clone of REFERENCE saying text."""
        if not REFERENCE.is_file(): self.skipTest(f'no reference clip at {REFERENCE}')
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

    def test_a_clone_line_with_an_empty_instruction_is_speech(self):
        # http.client raises IncompleteRead unless the chunked response ends with its last chunk.
        status, headers, pcm = self.speak('今天的风有点大，记得多穿一件衣服。')
        self.assertEqual(status, 200, pcm[:300])
        self.assertEqual((headers['x-sample-rate'], headers['x-sample-format']), ('24000', 's16le'))
        self.assertEqual(len(pcm) % 2, 0)
        samples = array('h', pcm)
        self.assertGreater(len(samples), 24000, 'under a second of audio')
        self.assertGreater(max(map(abs, samples)), 1000, 'silence')

    def test_a_log_file_gets_no_per_chunk_progress_bar(self):
        self.assertEqual(self.speak('好的。')[0], 200)
        out = self.server.output()
        # One summary per request ("\r100%|...|" then "N frames in M flushes"), no bar per chunk.
        requests = len(re.findall(r'^ +\d+ frames in \d+ flushes', out, re.M))
        self.assertGreater(requests, 0, out[-3000:])
        # Windows' C runtime writes each \n to the file as \r\n; a bar's \r has no \n after it.
        self.assertEqual(len(re.findall('\r(?!\n)', out)), requests, out[-3000:])


@unittest.skipUnless(sys.platform in BUILDS, NOT_BUILT)
class ParentExitTest(unittest.TestCase):
    def test_exits_once_its_parent_is_gone(self):
        if not MODEL.is_file(): self.skipTest(f'no model at {MODEL}')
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
        self.assertIn(f'parent {parent.pid} is gone', server.output())


if __name__ == '__main__':
    unittest.main()
