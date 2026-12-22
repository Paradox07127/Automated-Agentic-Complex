// Mirrors the dev console's main window into a web page, passes the page's mouse and keys back to it, and saves boxes drawn
// on it with a note to notes/ui-feedback/ in the main checkout.
// usage: python3 -I tools/dev/dev_console.py --remote-debugging-port=9333 --disable-backgrounding-occluded-windows \
//          --disable-renderer-backgrounding   (without the last two a covered window stops sending frames)
//        node tools/dev/ui_review.mjs   then open http://127.0.0.1:48781
//   EF_REVIEW_CDP  the shell's DevTools endpoint (default http://127.0.0.1:9333)
//   EF_REVIEW_PORT this page's port (default 48781)
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const { chromium } = createRequire(join(ROOT, 'web/package.json'))('playwright');
const CDP = process.env.EF_REVIEW_CDP ?? 'http://127.0.0.1:9333';
const PORT = Number(process.env.EF_REVIEW_PORT ?? 48781);
// notes/ lives in the main checkout only; a worktree reaches it through the common git dir.
const MAIN = dirname(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: ROOT, encoding: 'utf8' }).trim());
const OUT = join(MAIN, 'notes/ui-feedback');

const clients = new Set();
let session = null;
let page = null;
let frame = null;
let browser = null;

const pages = (browser) => browser.contexts().flatMap((c) => c.pages());
// The onboarding window loads main.html too, at #/onboarding.
const isMain = (p) => p.url().includes('main.html') && !p.url().includes('#/onboarding');
const NOTE_ID = /^\d{8}-\d{6}(?:-\d+)?$/;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function attach() {
  for (;;) {
    try {
      if (!browser) {
        browser = await chromium.connectOverCDP(CDP);
        browser.on('disconnected', () => { browser = null; });
      }
      let main = pages(browser).find(isMain);
      if (!main) {
        await pages(browser).find((p) => p.url().includes('stack.html'))?.evaluate(() => window.agenticComplex.window.openMain('home'));
        for (let i = 0; i < 20 && !main; i++, await wait(500)) main = pages(browser).find(isMain);
      }
      if (!main) throw new Error('no main window');
      const s = await main.context().newCDPSession(main);
      s.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
        frame = { data, w: metadata.deviceWidth, h: metadata.deviceHeight };
        const line = `data: ${JSON.stringify(frame)}\n\n`;
        for (const res of clients) res.write(line);
        s.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
      });
      await s.send('Page.startScreencast', { format: 'jpeg', quality: 85 });
      main.once('close', () => {
        session = page = frame = null;
        for (const res of clients) res.write('data: null\n\n');
        void attach();
      });
      session = s;
      page = main;
      console.log('mirroring', main.url());
      return;
    } catch (e) {
      console.log('waiting for the dev console shell:', e.message.split('\n')[0]);
      await wait(3000);
    }
  }
}

async function body(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

/** One saved box set: raw.png (the window as the shell draws it), marked.jpg (the frame with the boxes), note.json. */
async function save({ note, rects, marked }) {
  const at = new Date();
  const stamp = at.toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  await mkdir(OUT, { recursive: true });
  let id = stamp;
  for (let n = 2; ; n++) {
    try {
      await mkdir(join(OUT, id));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      id = `${stamp}-${n}`;
    }
  }
  const dir = join(OUT, id);
  const shot = await session.send('Page.captureScreenshot', { format: 'png' });
  const where = await page.evaluate(() => ({ hash: location.hash, theme: document.documentElement.dataset.theme ?? null, lang: document.documentElement.lang }));
  await writeFile(join(dir, 'raw.png'), Buffer.from(shot.data, 'base64'));
  await writeFile(join(dir, 'marked.jpg'), Buffer.from(marked.replace(/^data:image\/\w+;base64,/, ''), 'base64'));
  await writeFile(join(dir, 'note.json'), JSON.stringify({ at: at.toISOString(), note, rects, viewport: { w: frame?.w, h: frame?.h }, ...where }, null, 2));
  await appendFile(join(OUT, 'index.md'), `- [ ] ${id} \`${where.hash}\` ${note.replace(/\s+/g, ' ')} (${id}/marked.jpg)\n`);
  return id;
}

async function list() {
  const names = (await readdir(OUT).catch(() => [])).filter((n) => NOTE_ID.test(n)).sort().reverse();
  const notes = await Promise.all(names.map(async (n) => {
    try {
      return { id: n, ...JSON.parse(await readFile(join(OUT, n, 'note.json'), 'utf8')) };
    } catch (e) {
      // A save that failed or is still being written has no whole note.json.
      if (e.code === 'ENOENT' || e instanceof SyntaxError) return null;
      throw e;
    }
  }));
  return notes.filter(Boolean);
}

const server = createServer(async (req, res) => {
  const url = URL.parse(req.url, 'http://x');
  if (!url) {
    res.writeHead(400).end();
    return;
  }
  // Any page in the user's browser can reach this port, by a simple request or through DNS rebinding.
  const self = `127.0.0.1:${PORT}`;
  if (req.headers.host !== self || (req.headers.origin !== undefined && req.headers.origin !== `http://${self}`)) {
    res.writeHead(403).end();
    return;
  }
  if (req.method === 'POST' && req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    res.writeHead(415).end();
    return;
  }
  try {
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "frame-ancestors 'none'", 'x-frame-options': 'DENY' });
      res.end(PAGE);
    } else if (req.method === 'GET' && url.pathname === '/frames') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      clients.add(res);
      // null tells the page the app is not connected.
      res.write(`data: ${JSON.stringify(frame)}\n\n`);
      req.on('close', () => clients.delete(res));
    } else if (req.method === 'POST' && url.pathname === '/input') {
      const e = await body(req);
      if (!session) {
        res.writeHead(503).end();
        return;
      }
      if (e.kind === 'mouse') await session.send('Input.dispatchMouseEvent', e.event);
      else if (e.kind === 'key') await session.send('Input.dispatchKeyEvent', e.event);
      else if (e.kind === 'text') await session.send('Input.insertText', { text: e.text });
      res.writeHead(204).end();
    } else if (req.method === 'POST' && url.pathname === '/note') {
      if (!session) throw new Error('not connected to the app');
      const id = await save(await body(req));
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id }));
    } else if (req.method === 'GET' && url.pathname === '/notes') {
      const notes = await list();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(notes));
    } else if (req.method === 'GET' && url.pathname.startsWith('/shot/')) {
      const [, , id, file] = url.pathname.split('/');
      if (!NOTE_ID.test(id) || file !== 'marked.jpg') throw new Error('bad path');
      const shot = await readFile(join(OUT, id, file));
      res.writeHead(200, { 'content-type': 'image/jpeg' }).end(shot);
    } else {
      res.writeHead(404).end();
    }
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end(String(e.message));
  }
});

const PAGE = String.raw`<!doctype html>
<html lang="zh-Hans"><head><meta charset="utf-8"><title>界面圈改</title>
<style>
  body { margin: 0; display: grid; grid-template-columns: minmax(0, 1fr) 300px; height: 100vh; font: 13px -apple-system, sans-serif; background: #202124; color: #eee; }
  #stage { position: relative; display: grid; place-items: center; overflow: hidden; outline: none; }
  #stage img, #stage canvas { position: absolute; max-width: 100%; max-height: 100%; }
  #stage canvas { pointer-events: none; }
  body[data-mode='mark'] #stage canvas { pointer-events: auto; cursor: crosshair; }
  aside { display: flex; flex-direction: column; gap: 10px; padding: 12px; background: #2b2c2f; overflow: auto; }
  .seg { display: flex; border-radius: 999px; background: #444; padding: 2px; }
  .seg button { flex: 1; border: 0; border-radius: 999px; padding: 6px; background: none; color: #ddd; font: inherit; }
  .seg button[aria-pressed='true'] { background: #ffe14d; color: #111; font-weight: 600; }
  textarea { min-height: 90px; resize: vertical; border-radius: 8px; border: 1px solid #555; background: #1c1c1e; color: #eee; padding: 8px; font: inherit; }
  .save { border: 0; border-radius: 999px; padding: 8px; background: #ffe14d; color: #111; font: 600 13px -apple-system, sans-serif; }
  .save:disabled { opacity: .4; }
  #status { color: #999; }
  ol { margin: 0; padding-left: 18px; display: grid; gap: 8px; }
  ol img { width: 100%; border-radius: 4px; display: block; margin-top: 4px; }
  .hint { color: #999; line-height: 1.5; }
  #keys { position: absolute; opacity: 0; width: 1px; height: 1px; }
</style></head>
<body data-mode="use">
<div id="stage" tabindex="0"><img id="screen" alt="应用画面"><canvas id="marks"></canvas><textarea id="keys" aria-label="键盘输入"></textarea></div>
<aside>
  <div class="seg" role="group" aria-label="模式">
    <button id="use" aria-pressed="true">操作</button><button id="mark" aria-pressed="false">圈选</button>
  </div>
  <p class="hint" id="hint">在左边直接点、滚、打字，和用应用一样。要改的地方切到「圈选」。</p>
  <textarea id="note" placeholder="这里要怎么改"></textarea>
  <button class="save" id="save" disabled>保存这一条</button>
  <span id="status">连接中…</span>
  <ol id="saved" reversed></ol>
</aside>
<script>
const $ = (id) => document.getElementById(id);
const img = $('screen'), cv = $('marks'), ctx = cv.getContext('2d'), keys = $('keys');
let size = { w: 1, h: 1 }, rects = [], drag = null, mode = 'use', last = null;
const post = (path, data) => fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });

// The app sends a frame only when it repaints, so the newest one is kept while marking and shown on leaving.
const frames = new EventSource('/frames');
frames.onmessage = (m) => {
  last = JSON.parse(m.data);
  if (!last) $('status').textContent = '已断开';
  else if (mode !== 'mark') show(last);
};
frames.onerror = () => { $('status').textContent = '已断开'; };
function show(f) {
  size = { w: f.w, h: f.h };
  img.src = 'data:image/jpeg;base64,' + f.data;
  $('status').textContent = '已连接 · ' + f.w + '×' + f.h;
}
img.onload = () => {
  cv.width = img.naturalWidth; cv.height = img.naturalHeight;
  cv.style.width = img.clientWidth + 'px'; cv.style.height = img.clientHeight + 'px';
  draw();
};
addEventListener('resize', () => img.onload());

// Page px of the app from a point on the shown frame.
const at = (e) => { const r = img.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width * size.w, y: (e.clientY - r.top) / r.height * size.h }; };
const mods = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
const button = (b) => ['left', 'middle', 'right'][b] ?? 'none';
const send = (type, e, extra = {}) => { const p = at(e); post('/input', { kind: 'mouse', event: { type, x: p.x, y: p.y, modifiers: mods(e), button: button(e.button), buttons: e.buttons, clickCount: e.detail || 1, ...extra } }); };
let lastMove = 0, pressed = false;
img.addEventListener('mousedown', (e) => { e.preventDefault(); keys.focus(); pressed = true; send('mousePressed', e); });
addEventListener('mouseup', (e) => { if (pressed) send('mouseReleased', e); pressed = false; });
img.addEventListener('mousemove', (e) => { const now = performance.now(); if (now - lastMove < 30) return; lastMove = now; send('mouseMoved', e, { button: e.buttons ? 'left' : 'none' }); });
img.addEventListener('wheel', (e) => { e.preventDefault(); send('mouseWheel', e, { deltaX: e.deltaX, deltaY: e.deltaY, button: 'none' }); }, { passive: false });
img.addEventListener('contextmenu', (e) => e.preventDefault());
img.draggable = false;

// Keys: printable text goes in as text (IME too); the rest as key events with their modifiers.
let composing = false;
keys.addEventListener('compositionstart', () => { composing = true; });
keys.addEventListener('compositionend', (e) => { composing = false; if (e.data) post('/input', { kind: 'text', text: e.data }); keys.value = ''; });
keys.addEventListener('keydown', (e) => {
  if (composing || mode !== 'use') return;
  const printable = e.key.length === 1 && !e.metaKey && !e.ctrlKey;
  if (printable) return;
  e.preventDefault();
  post('/input', { kind: 'key', event: { type: 'rawKeyDown', key: e.key, code: e.code, windowsVirtualKeyCode: e.keyCode, nativeVirtualKeyCode: e.keyCode, modifiers: mods(e) } });
});
keys.addEventListener('keyup', (e) => {
  if (composing || mode !== 'use' || (e.key.length === 1 && !e.metaKey && !e.ctrlKey)) return;
  post('/input', { kind: 'key', event: { type: 'keyUp', key: e.key, code: e.code, windowsVirtualKeyCode: e.keyCode, nativeVirtualKeyCode: e.keyCode, modifiers: mods(e) } });
});
keys.addEventListener('input', (e) => { if (composing) return; if (keys.value) post('/input', { kind: 'text', text: keys.value }); keys.value = ''; });

// Boxes, in frame px.
const fp = (e) => { const r = cv.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width * cv.width, y: (e.clientY - r.top) / r.height * cv.height }; };
cv.addEventListener('mousedown', (e) => { drag = fp(e); });
cv.addEventListener('mousemove', (e) => { if (!drag) return; const p = fp(e); draw({ x: Math.min(drag.x, p.x), y: Math.min(drag.y, p.y), w: Math.abs(p.x - drag.x), h: Math.abs(p.y - drag.y) }); });
addEventListener('mouseup', (e) => {
  if (!drag) return;
  const p = fp(e);
  const r = { x: Math.min(drag.x, p.x), y: Math.min(drag.y, p.y), w: Math.abs(p.x - drag.x), h: Math.abs(p.y - drag.y) };
  drag = null;
  if (r.w > 4 && r.h > 4) rects.push(r);
  draw(); ready();
});
function draw(live) {
  ctx.clearRect(0, 0, cv.width, cv.height);
  ctx.lineWidth = Math.max(3, cv.width / 500); ctx.strokeStyle = '#ff2d55';
  for (const r of live ? [...rects, live] : rects) ctx.strokeRect(r.x, r.y, r.w, r.h);
}
let saving = false;
const ready = () => { $('save').disabled = saving || !(rects.length && $('note').value.trim()); };
$('note').addEventListener('input', ready);

function setMode(m) {
  mode = m; document.body.dataset.mode = m;
  $('use').setAttribute('aria-pressed', m === 'use'); $('mark').setAttribute('aria-pressed', m === 'mark');
  $('hint').textContent = m === 'mark' ? '画面已停住。拖出一个或几个框，写上要怎么改，再保存。按 Esc 清掉框。' : '在左边直接点、滚、打字，和用应用一样。要改的地方切到「圈选」。';
  if (m === 'use') { rects = []; draw(); ready(); if (last) show(last); }
}
$('use').onclick = () => setMode('use');
$('mark').onclick = () => setMode('mark');
addEventListener('keydown', (e) => { if (mode === 'mark' && e.key === 'Escape') { rects = []; draw(); ready(); } });

$('save').onclick = async () => {
  if (saving) return;
  saving = true; ready();
  try {
    const c = document.createElement('canvas'); c.width = cv.width; c.height = cv.height;
    const g = c.getContext('2d'); g.drawImage(img, 0, 0); g.drawImage(cv, 0, 0);
    const scale = size.w / cv.width;
    const note = $('note').value;
    const res = await post('/note', { note: note.trim(), rects: rects.map((r) => ({ x: Math.round(r.x * scale), y: Math.round(r.y * scale), w: Math.round(r.w * scale), h: Math.round(r.h * scale) })), marked: c.toDataURL('image/jpeg', 0.9) });
    if (!res.ok) { $('status').textContent = '保存失败：' + await res.text(); return; }
    // Text typed while saving is a new draft.
    if ($('note').value === note) $('note').value = '';
    setMode('use'); load();
  } catch {
    $('status').textContent = '保存失败';
  } finally {
    saving = false; ready();
  }
};

async function load() {
  let notes;
  try {
    const res = await fetch('/notes');
    if (!res.ok) throw new Error(res.status);
    notes = await res.json();
  } catch {
    $('saved').textContent = '读取失败';
    return;
  }
  $('saved').innerHTML = '';
  for (const n of notes) {
    const li = document.createElement('li');
    li.textContent = n.note;
    const pic = new Image(); pic.src = '/shot/' + n.id + '/marked.jpg'; pic.alt = n.note;
    li.append(pic); $('saved').append(li);
  }
}
load();
</script></body></html>`;

server.listen(PORT, '127.0.0.1', () => console.log(`open http://127.0.0.1:${PORT}`));
void attach();
