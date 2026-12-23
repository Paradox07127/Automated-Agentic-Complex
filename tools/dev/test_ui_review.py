from datetime import datetime, timedelta, timezone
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
const session = { on() {}, async send(method, params) {
  appendFileSync(process.env.UI_REVIEW_SENT, JSON.stringify({ method, params }) + '\n');
  return method === 'Page.captureScreenshot' ? { data: '' } : {}; } };
const page = { url: () => 'app://main.html', once() {}, evaluate: async () => ({ hash: '#/home', theme: null, lang: 'zh-Hans' }),
  context: () => ({ newCDPSession: async () => session }) };
module.exports = { chromium: { connectOverCDP: async () => ({ on() {}, contexts: () => [{ pages: () => [page] }] }) } };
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
        # Notes go to the main checkout of the script's repository: a scratch repository here.
        repo = self.tmp / 'repo'
        (repo / 'tools/dev').mkdir(parents=True)
        shutil.copyfile(SCRIPT, repo / 'tools/dev/ui_review.mjs')
        subprocess.run(['git', 'init', '-q', str(repo)], check=True)
        self.out = repo / 'notes/ui-feedback'
        env = dict(os.environ, EF_REVIEW_PORT=str(self.port), EF_REVIEW_CDP='http://127.0.0.1:1', UI_REVIEW_SENT=str(self.sent))
        proc = subprocess.Popen(['node', '--require', str(self.tmp / 'preload.cjs'), str(repo / 'tools/dev/ui_review.mjs')],
                                env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding='utf-8')
        self.addCleanup(self.stop, proc)
        lines = queue.Queue()
        threading.Thread(target=lambda: [lines.put(line) for line in proc.stdout], daemon=True).start()
        seen = ''
        while 'open http' not in seen or 'mirroring' not in seen:
            seen += lines.get(timeout=15)

    def stop(self, proc):
        proc.kill()
        proc.wait(10)
        proc.stdout.close()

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

        self.assertEqual(self.request('GET', '/')[0], 200)
        self.assertEqual(self.request('POST', '/input', text, {'Origin': own, 'Content-Type': 'application/json'})[0], 204)
        self.assertEqual(self.inputs(), [{'method': 'Input.insertText', 'params': {'text': 'x'}}])

    def test_a_save_in_a_taken_second_keeps_the_earlier_note(self):
        now = datetime.now(timezone.utc)
        taken = [(now + timedelta(seconds=s)).strftime('%Y%m%d-%H%M%S') for s in range(-1, 4)]
        for stamp in taken:
            (self.out / stamp).mkdir(parents=True)
            (self.out / stamp / 'note.json').write_text(json.dumps({'note': 'earlier'}), encoding='utf-8')
        status, body = self.request('POST', '/note', json.dumps({'note': 'later', 'rects': [], 'marked': 'data:image/jpeg;base64,'}),
                                    {'Content-Type': 'application/json'})
        self.assertEqual(status, 200, body)
        self.assertNotIn(json.loads(body)['id'], taken)
        self.assertEqual({json.loads((self.out / s / 'note.json').read_text(encoding='utf-8'))['note'] for s in taken}, {'earlier'})


if __name__ == '__main__':
    unittest.main()
