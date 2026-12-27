"""gsv_server's exits: when the default voice fails to load partway (the DiT file is missing), or its port is taken, it
reports that and exits 1, not an abort; asked to exit over /control it is gone within seconds, not after its job janitor's
sleep. And the text it sends its sidecar carries upstream GPT-SoVITS's punctuation.

gsv_server is what voice/gsv/build.py builds from the current lock.json (tools/release/build_components.py's cache,
built on first use). The models come from GSV_BASE_DIR, else from the installed app's voice base for agentd's base
manifest. They are used in place (gsv_server only reads them), on the CPU device so the exit path is tested apart from
Metal's buffer accounting; the failed load runs on the GPU, as ggml-metal aborts at exit while any buffer of the freed
models is still allocated. Only that Metal test needs macOS. Skipped without the files.
"""
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
import wave

from support import MANIFEST, REPO, base_dir, free_port

# What gsv_server's default voice loads.
MODELS = tuple(entry['name'] for entry in MANIFEST['files']
               if 'variant' not in entry and '/' not in entry['name'] and entry['name'] != 'gsv-hubert-f16.gguf')
MISSING = 'gsv-dit-f16all.gguf'
# What gsv_engine::load opens before the DiT.
LOADED = ('gsv-refcode.gguf', 'gsv-cond-f16.gguf', 'resampy_kaiser_best.bin', 'gsv-bert-f16.gguf', 'gsv-ar-q8.gguf')


@unittest.skipUnless(sys.platform == 'darwin', 'the failed load exercises Metal')
class FailedLoadExitTest(unittest.TestCase):
    def test_missing_dit_exits_1(self):
        base = base_dir()
        if not all((base / name).is_file() for name in LOADED):
            self.skipTest(f'no base model files in {base}')
        sys.path.insert(0, str(REPO / 'tools/release'))
        import build_components
        server = build_components.gsv_server_macos()
        with tempfile.TemporaryDirectory() as tmp:
            models = Path(tmp) / 'models'
            models.mkdir()
            subprocess.run(['cp', '-c', *(str(base / name) for name in LOADED), str(models)], check=True)
            done = subprocess.run([str(server), '--models', str(models), '--device', 'gpu:0', '--host', '127.0.0.1',
                                   '--port', str(free_port()), '--log-dir', str(Path(tmp) / 'logs')],
                                  stdin=subprocess.DEVNULL, capture_output=True, timeout=120, cwd=tmp)
        err = done.stderr.decode('utf-8', 'replace')
        self.assertEqual(done.returncode, 1, err[-3000:])
        self.assertIn('engine load failed for voice: default', err)
        self.assertIn(MISSING, err)


@unittest.skipUnless(sys.platform in ('darwin', 'win32'), 'GSV builds on macOS and Windows')
class ServerExitTest(unittest.TestCase):
    def setUp(self):
        self.base = base_dir()
        if not all((self.base / name).is_file() for name in MODELS):
            self.skipTest(f'no base model files in {self.base}')
        sys.path.insert(0, str(REPO / 'tools/release'))
        import build_components
        self.server = (build_components.gsv_server_windows() / 'gsv_server.exe' if sys.platform == 'win32'
                       else build_components.gsv_server_macos())
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)

    def command(self, port):
        return [str(self.server), '--models', str(self.base), '--device', 'cpu', '--host', '127.0.0.1',
                '--port', str(port), '--log-dir', str(self.tmp / 'logs')]

    def test_port_in_use_exits_1(self):
        with socket.socket() as taken:
            taken.bind(('127.0.0.1', 0))
            taken.listen()
            done = subprocess.run(self.command(taken.getsockname()[1]), stdin=subprocess.DEVNULL, capture_output=True,
                                  timeout=120, cwd=self.tmp)
        err = done.stderr.decode('utf-8', 'replace')
        self.assertEqual(done.returncode, 1, err[-3000:])
        self.assertIn('listen failed', err)

    def test_control_exit_is_prompt(self):
        port = free_port()
        log = (self.tmp / 'server.log').open('wb')
        self.addCleanup(log.close)
        proc = subprocess.Popen(self.command(port), stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                cwd=self.tmp)
        self.addCleanup(proc.wait)
        self.addCleanup(proc.kill)
        url = f'http://127.0.0.1:{port}'
        deadline = time.monotonic() + 120
        while True:
            self.assertIsNone(proc.poll(), (self.tmp / 'server.log').read_text('utf-8', 'replace')[-3000:])
            try:
                with urllib.request.urlopen(url + '/health', timeout=2) as reply:
                    if reply.status == 200: break
            except OSError:
                pass
            self.assertLess(time.monotonic(), deadline, 'gsv_server never became healthy')
            time.sleep(0.2)
        with urllib.request.urlopen(url + '/control?command=exit', timeout=5) as reply:
            self.assertEqual(reply.status, 200)
        asked = time.monotonic()
        try:
            code = proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.fail(f'gsv_server still running {time.monotonic() - asked:.1f} s after /control?command=exit')
        self.assertEqual(code, 0, (self.tmp / 'server.log').read_text('utf-8', 'replace')[-3000:])


class RecordingSidecar(BaseHTTPRequestHandler):
    """A text sidecar that records each /g2p text; it gives phones for prompt, none for any other text, so the request
    fails right after the target text's G2P."""
    prompt, texts = None, []

    def log_message(self, *args):
        pass

    def reply(self, body):
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.reply({'ok': True, 'ready': True})

    def do_POST(self):
        text = json.loads(self.rfile.read(int(self.headers['Content-Length'])))['text']
        self.texts.append(text)
        phones = [10, 11, 12] if text.startswith(self.prompt) else [0]
        self.reply({'phones': phones, 'word2ph': [1] * len(phones), 'bert_ids': [], 'bert_segs': []})


@unittest.skipUnless(sys.platform in ('darwin', 'win32'), 'GSV builds on macOS and Windows')
class ServerPunctuationTest(unittest.TestCase):
    setUp, command = ServerExitTest.setUp, ServerExitTest.command

    def texts_sent(self, text, prompt):
        """The texts gsv_server asks its sidecar for in one /tts: the prompt's, then the first segment's."""
        RecordingSidecar.prompt, RecordingSidecar.texts = prompt, []
        sidecar = ThreadingHTTPServer(('127.0.0.1', 0), RecordingSidecar)
        threading.Thread(target=sidecar.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True).start()
        self.addCleanup(sidecar.server_close)
        self.addCleanup(sidecar.shutdown)
        reference = self.tmp / 'reference.wav'
        with wave.open(str(reference), 'wb') as clip:
            clip.setparams((1, 2, 32000, 0, 'NONE', 'not compressed'))
            clip.writeframes(b''.join(int(8000 * math.sin(i / 9.0)).to_bytes(2, 'little', signed=True)
                                      for i in range(32000 * 4)))
        port = free_port()
        log = (self.tmp / 'server.log').open('wb')
        self.addCleanup(log.close)
        proc = subprocess.Popen(self.command(port) + ['--sidecar', f'127.0.0.1:{sidecar.server_address[1]}'],
                                stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, cwd=self.tmp)
        self.addCleanup(proc.wait)
        self.addCleanup(proc.kill)
        body = json.dumps({'text': text, 'text_lang': 'zh', 'ref_audio_path': str(reference), 'prompt_text': prompt,
                           'prompt_lang': 'zh', 'stream': True}).encode()
        deadline = time.monotonic() + 120
        while len(RecordingSidecar.texts) < 2:
            self.assertIsNone(proc.poll(), (self.tmp / 'server.log').read_text('utf-8', 'replace')[-3000:])
            self.assertLess(time.monotonic(), deadline, (self.tmp / 'server.log').read_text('utf-8', 'replace')[-3000:])
            RecordingSidecar.texts.clear()
            try:
                urllib.request.urlopen(urllib.request.Request(f'http://127.0.0.1:{port}/tts', body), timeout=60).read()
            except (OSError, http.client.HTTPException):  # not listening yet, or the refused target text
                pass
            time.sleep(0.2)
        return RecordingSidecar.texts[:2]

    def test_streaming_marks_a_short_first_clause_and_an_unpunctuated_prompt(self):
        self.assertEqual(self.texts_sent('好，那我们开始吧', '参考文本'), ['参考文本。', '。好，那我们开始吧。'])


if __name__ == '__main__':
    unittest.main()
