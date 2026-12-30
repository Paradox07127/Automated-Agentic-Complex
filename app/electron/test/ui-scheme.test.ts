import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { uiServer } from '../src/main/ui-scheme.ts';

// <tmp>/dist is the served root and <tmp>/pictures its art; <tmp>/secret.js and the folder assets/escape leads to sit beside them.
const tmp = mkdtempSync(join(tmpdir(), 'ui-scheme-')), root = join(tmp, 'dist'), art = join(tmp, 'pictures'), outside = join(tmp, 'outside');
after(() => rmSync(tmp, { recursive: true, force: true }));
for (const dir of [join(root, 'assets'), join(root, 'characters/si'), art, outside]) mkdirSync(dir, { recursive: true });
const FONT = Buffer.alloc(3 * 1024 * 1024 + 17, 'font');
for (const [file, content] of [[join(root, 'main.html'), '<!doctype html>'], [join(root, 'assets/app.js'), 'export {}'], [join(root, 'assets/f.ttf'), FONT],
  [join(root, 'assets/notes.unknownext'), 'x'], [join(root, 'characters/si/head.png'), 'png'], [join(art, 'a.png'), 'picture'],
  [join(tmp, 'secret.js'), 'secret'], [join(outside, 'secret.js'), 'secret']] as const) writeFileSync(file, content);
symlinkSync(outside, join(root, 'assets/escape'), 'junction');
const get = uiServer(root, art);

test('the pages get their own files whole, under a policy that lets no other script run and nothing be sent out', async () => {
  for (const [path, type, content] of [['main.html', 'text/html; charset=utf-8', '<!doctype html>'], ['assets/app.js?v=1#x', 'text/javascript; charset=utf-8', 'export {}'],
    ['assets/f.ttf', 'font/ttf', FONT], ['art/a.png', 'image/png', 'picture']] as const) {
    const r = await get(`agentic-complex-ui://app/${path}`), policy = r.headers.get('Content-Security-Policy')!;
    assert.deepEqual([r.status, r.headers.get('Content-Type'), r.headers.get('X-Content-Type-Options')], [200, type, 'nosniff']);
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(Buffer.from(content)), path);
    assert.equal(r.headers.get('Content-Length'), String(Buffer.byteLength(content)), path);
    assert.match(r.headers.get('Cache-Control')!, path.startsWith('assets/') ? /immutable/ : /^no-cache$/, path);
    for (const rule of ["default-src 'none'", "script-src agentic-complex-ui: 'wasm-unsafe-eval'", 'connect-src agentic-complex-ui:', "form-action 'none'", "frame-src 'none'"]) {
      assert.ok(policy.split('; ').includes(rule), rule);
    }
  }
});

test('a page is marked for the game sprites its origin carries, from their own directory or its own, and not without them', async () => {
  const pages = (name: string, dirs: string[]) => {
    const at = join(tmp, name);
    for (const dir of ['', ...dirs]) mkdirSync(join(at, dir), { recursive: true });
    writeFileSync(join(at, 'stack.html'), '<!doctype html>\n<html lang="zh-CN"><title>页</title></html>');
    return at;
  };
  for (const [serve, marks] of [[uiServer(pages('bare', [])), ''], [uiServer(pages('packaged', ['art', 'game-ui'])), ' data-kit=""'],
    [uiServer(pages('repo', []), null, null, art), ' data-kit=""'], [uiServer(pages('gone', []), join(tmp, 'none'), null, join(tmp, 'none')), '']] as const) {
    const r = await serve('agentic-complex-ui://app/stack.html'), body = Buffer.from(await r.arrayBuffer());
    assert.equal(body.toString(), `<!doctype html>\n<html${marks} lang="zh-CN"><title>页</title></html>`);
    assert.deepEqual([r.headers.get('Content-Length'), r.headers.get('Cache-Control')], [String(body.length), 'no-cache']);
  }
});

test('no address reads a file outside the pages', async () => {
  for (const path of ['app/..%2Fsecret.js', 'app/assets%2F..%2F..%2Fsecret.js', 'app/art/..%2Fsecret.js', 'app/..%5Csecret.js', 'app/assets/app.js%00.html',
    'app/%E0%A4%A', 'app/assets/escape/secret.js', 'app/assets/notes.unknownext', 'app/characters/si/head.png', 'app/assets', 'app/', 'app/missing.js', 'other/main.html']) {
    const r = await get(`agentic-complex-ui://${path}`);
    assert.deepEqual([r.status, await r.text()], [404, ''], path);
  }
  const looks = uiServer(root, null, null, null, () => Buffer.from('a look'));
  assert.equal((await looks('agentic-complex-ui://app/characters%2F..%2Flooks%2Fa.png')).status, 404);
});

test('the files of a dance\'s lyrics are its effect file and fonts, from the first dance on, and nothing else beside them', async () => {
  const songs = join(tmp, 'songs/sources'), serve = uiServer(root, art, null, null, null, songs);
  const ask = async (name: string) => { const r = await serve(`agentic-complex-ui://app/dance-lyrics/${name}`); return [r.status, r.headers.get('Content-Type')]; };
  assert.equal((await ask('a.ass'))[0], 404);
  mkdirSync(songs, { recursive: true });
  for (const name of ['a.ass', 'b.ttc', 'c.wav', 'd.json', 'e.png']) writeFileSync(join(songs, name), 'x');
  assert.deepEqual([await ask('a.ass'), await ask('b.ttc')], [[200, 'text/plain; charset=utf-8'], [200, 'font/collection']]);
  for (const name of ['c.wav', 'd.json', 'e.png', '..%2Fsources%2Fa.ass', '']) assert.equal((await ask(name))[0], 404, name);
});

test('the user\'s own avatar is served from the first one on, and nothing else in its folder', async () => {
  const avatars = join(tmp, 'user-avatar'), serve = uiServer(root, art, null, null, null, null, avatars);
  const status = async (name: string) => (await serve(`agentic-complex-ui://app/user-avatar/${name}`)).status;
  assert.equal(await status('own-1.webp'), 404);
  mkdirSync(avatars, { recursive: true });
  for (const name of ['own-1.webp', 'own-2.html']) writeFileSync(join(avatars, name), 'x');
  assert.deepEqual([await status('own-1.webp'), await status('own-2.html'), await status('..%2Fsecret.js')], [200, 404, 404]);
});

test('a picture of a character is served under its own type only', async () => {
  const serve = uiServer(root, null, async () => Buffer.from('x')), url = 'agentic-complex-ui://app/characters/si/card';
  const reply = await serve(`${url}.webp`);
  assert.deepEqual([reply.status, reply.headers.get('Content-Type')], [200, 'image/webp']);
  assert.equal((await serve(`${url}.png`)).status, 404);
});
