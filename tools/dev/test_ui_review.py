import http.client
import json
import os
from pathlib import Path
import queue
import shutil
import socket
import subprocess
import tempfile
import threading
import unittest

SCRIPT = Path(__file__).resolve().parent / 'ui_review.mjs'

# Stands in for playwright: one main window whose DevTools session writes every command to a log instead of the app.
PLAYWRIGHT_STUB = r"""
const { appendFileSync } = require('node:fs');
const session = { on() {}, async send(method, params) { appendFileSync(process.env.UI_REVIEW_SENT, JSON.stringify({ method, params }) + '\n'); return {}; } };
const main = { url: () => 'app://main.html', once() {}, context: () => ({ newCDPSession: async () => session }) };
const browser = { on() {}, contexts: () => [{ pages: () => [main] }] };
module.exports = { chromium: { connectOverCDP: async () => browser } };
"""
PRELOAD = r"""
const Module = require('node:module');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  return request === 'playwright' ? require('node:path').join(__dirname, 'playwright_stub.cjs') : resolve.call(this, request, ...rest);
};
"""


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


class UiReviewServerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        (self.tmp / 'playwright_stub.cjs').write_text(PLAYWRIGHT_STUB, encoding='utf-8')
        (self.tmp / 'preload.cjs').write_text(PRELOAD, encoding='utf-8')
        self.sent = self.tmp / 'sent.jsonl'
        self.sent.write_text('', encoding='utf-8')
        self.port = free_port()
        env = dict(os.environ, EF_REVIEW_PORT=str(self.port), EF_REVIEW_CDP='http://127.0.0.1:1', UI_REVIEW_SENT=str(self.sent))
        self.proc = subprocess.Popen(['node', '--require', str(self.tmp / 'preload.cjs'), str(SCRIPT)], env=env,
                                     stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding='utf-8')
        self.addCleanup(self.stop)
        lines = queue.Queue()
        threading.Thread(target=lambda: [lines.put(line) for line in self.proc.stdout], daemon=True).start()
        seen = ''
        while 'open http' not in seen or 'mirroring' not in seen:
            seen += lines.get(timeout=15)

    def stop(self):
        self.proc.kill()
        self.proc.wait(10)
        self.proc.stdout.close()

    def request(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=10)
        try:
            conn.request(method, path, body=body, headers={'Host': f'127.0.0.1:{self.port}', **(headers or {})})
            res = conn.getresponse()
            return res.status, res.read()
        finally:
            conn.close()

    def inputs(self):
        sent = [json.loads(line) for line in self.sent.read_text(encoding='utf-8').splitlines()]
        return [s for s in sent if s['method'].startswith('Input.')]

    def test_refuses_other_pages_and_non_json_bodies_and_keeps_its_own_page(self):
        text = json.dumps({'kind': 'text', 'text': 'x'})
        own = f'http://127.0.0.1:{self.port}'
        self.assertEqual(self.request('POST', '/input', text, {'Origin': 'http://evil.example', 'Content-Type': 'application/json'})[0], 403)
        self.assertEqual(self.request('POST', '/input', text, {'Content-Type': 'text/plain;charset=UTF-8'})[0], 415)
        self.assertEqual(self.request('POST', '/input', text, {'Origin': own, 'Content-Type': 'application/x-www-form-urlencoded'})[0], 415)
        self.assertEqual(self.request('POST', '/input', text, {'Host': f'evil.example:{self.port}', 'Content-Type': 'application/json'})[0], 403)
        self.assertEqual(self.request('POST', '/note', '{}', {'Content-Type': 'text/plain'})[0], 415)
        self.assertEqual(self.request('GET', '/', headers={'Origin': 'http://evil.example'})[0], 403)
        self.assertEqual(self.inputs(), [])

        status, page = self.request('GET', '/')
        self.assertEqual(status, 200)
        self.assertIn(b"headers: { 'content-type': 'application/json' }", page)
        self.assertEqual(self.request('POST', '/input', text, {'Origin': own, 'Content-Type': 'application/json'})[0], 204)
        self.assertEqual(self.inputs(), [{'method': 'Input.insertText', 'params': {'text': 'x'}}])


if __name__ == '__main__':
    unittest.main()
