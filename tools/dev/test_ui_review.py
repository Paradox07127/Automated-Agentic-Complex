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

# Stands in for playwright: the windows UI_REVIEW_PAGES names (one main window by default), whose DevTools session
# writes every command to a log instead of the app.
PLAYWRIGHT_STUB = r"""
const { appendFileSync } = require('node:fs');
const session = { on() {}, async send(method, params) { appendFileSync(process.env.UI_REVIEW_SENT, JSON.stringify({ method, params }) + '\n'); return method === 'Page.captureScreenshot' ? { data: '' } : {}; } };
const pages = JSON.parse(process.env.UI_REVIEW_PAGES ?? '["app://main.html"]').map((url) => ({
  url: () => url, once() {}, evaluate: async () => ({ hash: '#/home', theme: null, lang: 'zh-Hans' }),
  context: () => ({ newCDPSession: async () => session }) }));
const browser = { on() {}, contexts: () => [{ pages: () => pages }] };
module.exports = { chromium: { connectOverCDP: async () => browser } };
"""
# Runs the review page's script against a minimal DOM and prints what the page shows after each step.
PAGE_HARNESS = r"""
const fs = require('node:fs'), vm = require('node:vm');
const html = fs.readFileSync(process.argv[2], 'utf8');
const code = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
const listeners = (o) => { o.on = {}; o.addEventListener = (t, f) => { o.on[t] = f; }; return o; };
const element = () => listeners({ value: '', textContent: '', disabled: false, src: '', width: 100, height: 100, naturalWidth: 100,
  clientWidth: 100, clientHeight: 100, style: {}, dataset: {}, setAttribute() {}, focus() {}, append() {}, toDataURL: () => 'data:',
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
  getContext: () => ({ clearRect() {}, strokeRect() {}, drawImage() {} }) });
const els = {};
let stream, answer;
const win = listeners({
  document: { getElementById: (id) => (els[id] ??= element()), createElement: element, body: { dataset: {} }, documentElement: {} },
  EventSource: class { constructor() { stream = this; } },
  fetch: (path) => path === '/notes' ? Promise.resolve({ json: async () => [] }) : new Promise((r) => { answer = r; }),
  performance, Image: class {}, JSON, Math, Promise,
});
vm.runInNewContext(code, win);
const frame = (data) => stream.onmessage({ data: JSON.stringify({ data, w: 10, h: 10 }) });
const tick = () => new Promise((r) => setImmediate(r));
(async () => {
  const out = {};
  frame('A'); els.mark.onclick(); frame('B'); els.use.onclick();
  out.after_mark = els.screen.src;
  els.mark.onclick(); els.note.value = 'x';
  els.marks.on.mousedown({ clientX: 0, clientY: 0 }); win.on.mouseup({ clientX: 50, clientY: 50 });
  out.ready = !els.save.disabled;
  const saving = els.save.onclick();
  out.while_saving = els.save.disabled;
  answer({ ok: false, text: async () => 'busy' }); await saving; await tick();
  out.after_failure = els.save.disabled;
  console.log(JSON.stringify(out));
})();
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
        self.seen = self.start(repo / 'tools/dev/ui_review.mjs')

    def start(self, script, pages=None):
        env = dict(os.environ, EF_REVIEW_PORT=str(self.port), EF_REVIEW_CDP='http://127.0.0.1:1', UI_REVIEW_SENT=str(self.sent),
                   **({'UI_REVIEW_PAGES': json.dumps(pages)} if pages else {}))
        self.proc = subprocess.Popen(['node', '--require', str(self.tmp / 'preload.cjs'), str(script)], env=env,
                                     stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding='utf-8')
        self.addCleanup(self.stop, self.proc)
        lines = queue.Queue()
        threading.Thread(target=lambda: [lines.put(line) for line in self.proc.stdout], daemon=True).start()
        seen = ''
        while 'open http' not in seen or 'mirroring' not in seen:
            seen += lines.get(timeout=15)
        return seen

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

        status, page = self.request('GET', '/')
        self.assertEqual(status, 200)
        self.assertIn(b"headers: { 'content-type': 'application/json' }", page)
        self.assertEqual(self.request('POST', '/input', text, {'Origin': own, 'Content-Type': 'application/json'})[0], 204)
        self.assertEqual(self.inputs(), [{'method': 'Input.insertText', 'params': {'text': 'x'}}])

    def test_mirrors_the_main_window_rather_than_onboarding(self):
        self.assertIn('mirroring app://main.html\n', self.seen)
        self.stop(self.proc)
        seen = self.start(self.out.parents[1] / 'tools/dev/ui_review.mjs', ['app://main.html#/onboarding', 'app://main.html#/home'])
        self.assertIn('mirroring app://main.html#/home\n', seen)

    def note(self, text):
        status, body = self.request('POST', '/note', json.dumps({'note': text, 'rects': [], 'marked': 'data:image/jpeg;base64,'}),
                                    {'Content-Type': 'application/json'})
        self.assertEqual(status, 200, body)
        return json.loads(body)['id']

    def test_a_save_in_a_taken_second_keeps_the_earlier_note(self):
        now = datetime.now(timezone.utc)
        taken = [(now + timedelta(seconds=s)).strftime('%Y%m%d-%H%M%S') for s in range(-1, 4)]
        for stamp in taken:
            (self.out / stamp).mkdir(parents=True)
            (self.out / stamp / 'note.json').write_text(json.dumps({'note': 'earlier'}), encoding='utf-8')
        saved = self.note('later')
        self.assertNotIn(saved, taken)
        self.assertEqual({json.loads((self.out / s / 'note.json').read_text(encoding='utf-8'))['note'] for s in taken}, {'earlier'})
        status, body = self.request('GET', f'/shot/{saved}/marked.jpg')
        self.assertEqual(status, 200, body)

    def test_a_note_without_a_whole_note_json_is_left_out_of_the_list(self):
        saved = self.note('kept')
        (self.out / '20260101-000000').mkdir()
        (self.out / '20260101-000001').mkdir()
        (self.out / '20260101-000001' / 'note.json').write_text('{"no', encoding='utf-8')
        status, body = self.request('GET', '/notes')
        self.assertEqual(status, 200, body)
        self.assertEqual([(n['id'], n['note']) for n in json.loads(body)], [(saved, 'kept')])

    def test_the_page_shows_the_newest_frame_after_marking_and_holds_save_while_saving(self):
        page = self.tmp / 'page.html'
        page.write_bytes(self.request('GET', '/')[1])
        (self.tmp / 'harness.cjs').write_text(PAGE_HARNESS, encoding='utf-8')
        run = subprocess.run(['node', str(self.tmp / 'harness.cjs'), str(page)], capture_output=True, text=True, encoding='utf-8', timeout=30)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(json.loads(run.stdout), {'after_mark': 'data:image/jpeg;base64,B', 'ready': True, 'while_saving': True,
                                                  'after_failure': False})


if __name__ == '__main__':
    unittest.main()
