import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CSP } from '../src/common/ui.ts';
import { uiServer } from '../src/main/ui-scheme.ts';

// <tmp>/dist is the served root; <tmp>/secret.txt sits beside it.
const tmp = mkdtempSync(join(tmpdir(), 'ui-scheme-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const root = join(tmp, 'dist');
mkdirSync(join(root, 'assets'), { recursive: true });
mkdirSync(join(root, 'characters/si'), { recursive: true });
writeFileSync(join(root, 'main.html'), '<!doctype html>');
writeFileSync(join(root, 'assets/app.js'), 'export {}');
writeFileSync(join(root, 'assets/notes.unknownext'), 'x');
writeFileSync(join(root, 'characters/si/head.png'), 'png');
writeFileSync(join(tmp, 'secret.txt'), 'secret');
writeFileSync(join(tmp, 'secret.js'), 'secret');
symlinkSync(join(tmp, 'secret.js'), join(root, 'assets/escape.js'));
const serve = uiServer(root);
const IMMUTABLE = 'public, max-age=31536000, immutable';

test('serves files under the root with their type and the CSP', async () => {
  const r = await serve('agentic-complex-ui://app/main.html');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Content-Type'), 'text/html; charset=utf-8');
  assert.equal(r.headers.get('Content-Security-Policy'), CSP);
  assert.equal(r.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(await r.text(), '<!doctype html>');
  const js = await serve('agentic-complex-ui://app/./assets/app.js?v=1#x');
  assert.equal(js.status, 200);
  assert.equal(js.headers.get('Content-Type'), 'text/javascript; charset=utf-8');
  assert.equal(js.headers.get('Content-Length'), '9');
  assert.equal(await js.text(), 'export {}');
});

test('a large file is streamed whole with its length, and each answer reads the file as it is now', async () => {
  const bytes = Buffer.alloc(3 * 1024 * 1024 + 17);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) & 0xff;
  const file = join(root, 'assets/font-AbC123.ttf');
  writeFileSync(file, bytes);
  utimesSync(file, 1000, 1000);
  const r = await serve('agentic-complex-ui://app/assets/font-AbC123.ttf');
  assert.equal(r.headers.get('Content-Type'), 'font/ttf');
  assert.equal(r.headers.get('Content-Length'), String(bytes.length));
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(bytes));
  writeFileSync(file, Buffer.alloc(bytes.length, 7));
  utimesSync(file, 1000, 1000);
  assert.ok(Buffer.from(await (await serve('agentic-complex-ui://app/assets/font-AbC123.ttf')).arrayBuffer()).equals(Buffer.alloc(bytes.length, 7)),
    'the same size and time, new bytes');
});

test('the built assets and fonts are kept by the page as immutable; the pages, art and characters are asked again', async () => {
  mkdirSync(join(root, 'fonts'), { recursive: true });
  writeFileSync(join(root, 'fonts/plain.woff2'), 'woff2');
  const art = join(tmp, 'cache-art');
  mkdirSync(join(art, 'brand'), { recursive: true });
  writeFileSync(join(art, 'brand/emblem.png'), 'emblem');
  writeFileSync(join(root, 'stack.png'), 'png');
  const s = uiServer(root, art, { bytes: () => Buffer.from('head'), image: () => { throw new Error('unused'); } });
  for (const url of ['agentic-complex-ui://app/assets/app.js', 'agentic-complex-ui://app/fonts/plain.woff2']) {
    assert.equal((await s(url)).headers.get('Cache-Control'), IMMUTABLE, url);
  }
  for (const url of ['agentic-complex-ui://app/main.html', 'agentic-complex-ui://app/stack.png', 'agentic-complex-ui://app/art/brand/emblem.png',
    'agentic-complex-ui://app/characters/si/head.png']) {
    const r = await s(url);
    assert.equal(r.status, 200, url);
    assert.equal(r.headers.get('Cache-Control'), 'no-cache', url);
  }
});

test('refuses paths that leave the root, odd bytes, other hosts and unknown types with a 404 that keeps the CSP', async () => {
  for (const url of [
    'agentic-complex-ui://app/..%2Fsecret.txt',
    'agentic-complex-ui://app/assets%2F..%2F..%2Fsecret.js',
    'agentic-complex-ui://app/assets/..%2F..%2Fsecret.js',
    'agentic-complex-ui://app/..%5Csecret.js',
    'agentic-complex-ui://app/assets/app.js%00.html',
    'agentic-complex-ui://app/%E0%A4%A',
    'agentic-complex-ui://app/assets/escape.js',
    'agentic-complex-ui://app/assets/notes.unknownext',
    'agentic-complex-ui://app/characters/si/head.png',
    'agentic-complex-ui://app/assets',
    'agentic-complex-ui://app/',
    'agentic-complex-ui://app/missing.js',
    'agentic-complex-ui://other/main.html',
    'file:///etc/passwd',
    'not a url',
  ]) {
    const r = await serve(url);
    assert.equal(r.status, 404, url);
    assert.equal((await r.arrayBuffer()).byteLength, 0, url);
    assert.equal(r.headers.get('Content-Security-Policy'), CSP, url);
    assert.equal(r.headers.get('X-Content-Type-Options'), 'nosniff', url);
    assert.equal(r.headers.get('Content-Type'), 'text/plain; charset=utf-8', url);
    assert.equal(r.headers.get('Cache-Control'), null, url);
  }
});

test('art/ comes from the UI art directory, as ui/art of the web-ui component; without one it is a 404', async () => {
  const art = join(tmp, 'ui-art');
  mkdirSync(join(art, 'brand'), { recursive: true });
  writeFileSync(join(art, 'brand/emblem.png'), 'emblem');
  writeFileSync(join(tmp, 'outside.png'), 'outside');
  const withArt = uiServer(root, art);
  const r = await withArt('agentic-complex-ui://app/art/brand/emblem.png');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Content-Type'), 'image/png');
  assert.equal(r.headers.get('Content-Security-Policy'), CSP);
  assert.equal(await r.text(), 'emblem');
  assert.equal((await withArt('agentic-complex-ui://app/art/..%2F..%2Foutside.png')).status, 404);
  assert.equal((await withArt('agentic-complex-ui://app/art/brand/missing.png')).status, 404);
  assert.equal((await withArt('agentic-complex-ui://app/main.html')).status, 200);
  for (const s of [serve, uiServer(root, join(tmp, 'no-such-art')), uiServer(root, null)]) {
    assert.equal((await s('agentic-complex-ui://app/art/brand/emblem.png')).status, 404);
  }
});

test('game-ui/ comes from the game UI art directory, else from the root as ui/game-ui of the web-ui component', async () => {
  const gameUi = join(tmp, 'game-ui');
  mkdirSync(join(gameUi, 'cardtable/hud'), { recursive: true });
  writeFileSync(join(gameUi, 'cardtable/face2d.json'), '{}');
  writeFileSync(join(gameUi, 'cardtable/hud/deco.png'), 'deco');
  const withGameUi = uiServer(root, null, null, gameUi);
  const r = await withGameUi('agentic-complex-ui://app/game-ui/cardtable/hud/deco.png');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Content-Type'), 'image/png');
  assert.equal(r.headers.get('Content-Security-Policy'), CSP);
  assert.equal(await r.text(), 'deco');
  assert.equal((await withGameUi('agentic-complex-ui://app/game-ui/cardtable/face2d.json')).headers.get('Content-Type'), 'application/json');
  assert.equal((await withGameUi('agentic-complex-ui://app/game-ui/..%2Fsecret.txt')).status, 404);
  assert.equal((await withGameUi('agentic-complex-ui://app/game-ui/cardtable/hud/missing.png')).status, 404);
  assert.equal((await withGameUi('agentic-complex-ui://app/main.html')).status, 200);
  for (const s of [serve, uiServer(root, null, null, join(tmp, 'no-such-game-ui'))]) {
    assert.equal((await s('agentic-complex-ui://app/game-ui/cardtable/hud/deco.png')).status, 404);
  }
  const packaged = join(tmp, 'packaged');
  mkdirSync(join(packaged, 'game-ui/cardtable/hud'), { recursive: true });
  writeFileSync(join(packaged, 'game-ui/cardtable/hud/deco.png'), 'packed');
  assert.equal(await (await uiServer(packaged)('agentic-complex-ui://app/game-ui/cardtable/hud/deco.png')).text(), 'packed');
});

test('the CSP allows scripts, styles and fonts only from the UI scheme, and no network, frames or forms', () => {
  // web/vite.config.ts builds for this policy: no inline script, no asset inlined as data:.
  assert.equal(CSP, "default-src 'none'; script-src agentic-complex-ui:; style-src agentic-complex-ui:; "
    + "img-src agentic-complex-ui: data: blob:; font-src agentic-complex-ui:; connect-src agentic-complex-ui:; frame-src 'none'; "
    + "object-src 'none'; base-uri 'none'; form-action 'none'");
});

test('a file that cannot be read once found answers the 404 with the CSP',
  { skip: process.platform === 'win32' ? 'POSIX file modes' : false }, async () => {
    const gone = uiServer(root, null, { bytes: () => null, image: () => { throw new Error('unused'); } });
    const head = await gone('agentic-complex-ui://app/characters/cedar/head.png');
    assert.deepEqual([head.status, head.headers.get('Content-Security-Policy')], [404, CSP]);
    if (process.getuid?.() === 0) return;
    writeFileSync(join(root, 'assets/locked.js'), 'x');
    chmodSync(join(root, 'assets/locked.js'), 0o000);
    try {
      const locked = await serve('agentic-complex-ui://app/assets/locked.js');
      assert.deepEqual([locked.status, locked.headers.get('Content-Security-Policy')], [404, CSP]);
    } finally {
      chmodSync(join(root, 'assets/locked.js'), 0o600);
    }
  });

test('static image responses use the bounded (path, mtime, size) LRU cache, invalidate on file update and preserve security headers', async () => {
  const art = join(tmp, 'lru-art');
  mkdirSync(art, { recursive: true });
  const a = join(art, 'a.png'), b = join(art, 'b.png'), c = join(art, 'c.png');
  writeFileSync(a, 'alpha-v1');
  utimesSync(a, 1000, 1000);
  writeFileSync(b, 'beta-v1');
  utimesSync(b, 1000, 1000);
  writeFileSync(c, 'gamma-v1');
  utimesSync(c, 1000, 1000);
  writeFileSync(join(tmp, 'escape.png'), 'secret-png');
  symlinkSync(join(tmp, 'escape.png'), join(art, 'escape.png'));

  const reads: string[] = [];
  const cached = uiServer(root, art, null, null, null, {
    maxCacheEntries: 2,
    fs: {
      readFile: async (p) => {
        reads.push(p);
        return readFile(p);
      },
    },
  });

  // First read populates cache; second read is a cache hit with zero extra readFile calls.
  const r1 = await cached('agentic-complex-ui://app/art/a.png');
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(r1.headers.get('Content-Security-Policy'), CSP);
  assert.equal(await r1.text(), 'alpha-v1');
  const r2 = await cached('agentic-complex-ui://app/art/a.png');
  assert.equal(r2.status, 200);
  assert.equal(await r2.text(), 'alpha-v1');
  assert.equal(reads.length, 1, 'second request hits image LRU cache');

  // Updating file invalidates cached entry by mtime/size.
  writeFileSync(a, 'alpha-v2-updated');
  utimesSync(a, 2000, 2000);
  const r3 = await cached('agentic-complex-ui://app/art/a.png');
  assert.equal(await r3.text(), 'alpha-v2-updated');
  assert.equal(reads.length, 2, 'updated file invalidates cache');

  // LRU eviction with maxCacheEntries=2: load b, touch a (now MRU), load c -> evicts b, keeps a.
  assert.equal(await (await cached('agentic-complex-ui://app/art/b.png')).text(), 'beta-v1');
  assert.equal(reads.length, 3);
  assert.equal(await (await cached('agentic-complex-ui://app/art/a.png')).text(), 'alpha-v2-updated');
  assert.equal(reads.length, 3, 'a stays cached and moves to MRU');
  assert.equal(await (await cached('agentic-complex-ui://app/art/c.png')).text(), 'gamma-v1');
  assert.equal(reads.length, 4);
  assert.equal(await (await cached('agentic-complex-ui://app/art/a.png')).text(), 'alpha-v2-updated');
  assert.equal(reads.length, 4, 'a was retained over b');
  assert.equal(await (await cached('agentic-complex-ui://app/art/b.png')).text(), 'beta-v1');
  assert.equal(reads.length, 5, 'b was evicted and re-read');

  // Symlink escape on image file is still rejected with 404, CSP and nosniff.
  const escaped = await cached('agentic-complex-ui://app/art/escape.png');
  assert.equal(escaped.status, 404);
  assert.equal(escaped.headers.get('Content-Security-Policy'), CSP);
  assert.equal(escaped.headers.get('X-Content-Type-Options'), 'nosniff');
});
