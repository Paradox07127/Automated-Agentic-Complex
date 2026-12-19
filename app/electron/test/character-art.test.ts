// The scheme's `characters/<id>/<kind>.png`, over a library in a temporary directory.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CSP } from '../src/common/ui.ts';
import { characterArt } from '../src/main/ops/character.ts';
import { type ArtImage, uiServer } from '../src/main/ui-scheme.ts';
import { writeLibrary } from './character-package.ts';

const tmp = mkdtempSync(join(tmpdir(), 'art-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const library = join(tmp, 'library');
writeFileSync(join(tmp, 'secret.png'), 'secret');

const ref = (file: string) => ({ file });
const definition = (id: string, ui: Record<string, unknown>) => ({ id, display: { name: { 'zh-Hans': id } }, components: { ui } });

const catalog = writeLibrary(library, [
  { id: 'si', entries: { 'character.json': definition('si', { head: ref('ui/head.png'), portrait: ref('ui/portrait.png'), background: ref('ui/background.png') }),
    'ui/head.png': 'head', 'ui/portrait.png': 'portrait', 'ui/background.png': 'background' } },
  { id: 'ember', entries: { 'character.json': definition('ember', { head: ref('../../secret.png'), portrait: ref('/etc/hosts') }) } },
  { id: 'yvonne', entries: { 'character.json': definition('yvonne', { head: ref('ui/head.png') }) } },
]);

test('the scheme serves the head as it is and the portrait at most 1024 pixels on its longest side, once per character', async () => {
  const root = join(tmp, 'dist');
  mkdirSync(root, { recursive: true });
  const images: string[] = [];
  const image = (bytes: Buffer): ArtImage => {
    images.push(bytes.toString());
    return {
      isEmpty: () => false, getSize: () => ({ width: 2048, height: 3072 }), toPNG: () => Buffer.from('full'),
      resize: (o) => ({ toPNG: () => Buffer.from(`${o.width}x${o.height} ${o.quality}`) }),
    };
  };
  const serve = uiServer(root, null, { bytes: (id, kind) => characterArt(catalog, id, kind), image });
  const head = await serve('agentic-complex-ui://app/characters/si/head.png');
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Type'), 'image/png');
  assert.equal(head.headers.get('Content-Security-Policy'), CSP);
  assert.equal(head.headers.get('Content-Length'), '4');
  assert.equal(await head.text(), 'head');
  assert.equal(await (await serve('agentic-complex-ui://app/characters/si/portrait.png')).text(), '683x1024 best');
  assert.equal((await serve('agentic-complex-ui://app/characters/si/portrait.png')).status, 200);
  assert.deepEqual(images, ['portrait'], 'the downscaled portrait is kept');
  for (const url of [
    'agentic-complex-ui://app/characters/yvonne/head.png',
    'agentic-complex-ui://app/characters/ember/head.png',
    'agentic-complex-ui://app/characters/ember/portrait.png',
    'agentic-complex-ui://app/characters/si/head.jpg',
    'agentic-complex-ui://app/characters/si/face.png',
    'agentic-complex-ui://app/characters/si/background.png',
    'agentic-complex-ui://app/characters/si/ui/head.png',
    'agentic-complex-ui://app/characters/..%2Fsecret/head.png',
    'agentic-complex-ui://app/characters/%2E%2E/head.png',
    'agentic-complex-ui://other/characters/si/head.png',
  ]) {
    const r = await serve(url);
    assert.equal(r.status, 404, url);
    assert.equal((await r.arrayBuffer()).byteLength, 0, url);
    assert.equal(r.headers.get('Content-Security-Policy'), CSP, url);
  }
  const small = uiServer(root, null, { bytes: (id, kind) => characterArt(catalog, id, kind),
    image: () => ({ isEmpty: () => false, getSize: () => ({ width: 300, height: 200 }), toPNG: () => Buffer.from('small'),
      resize: () => { throw new Error('not resized'); } }) });
  assert.equal(await (await small('agentic-complex-ui://app/characters/si/portrait.png')).text(), 'small');
  const broken = uiServer(root, null, { bytes: (id, kind) => characterArt(catalog, id, kind),
    image: () => ({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }), toPNG: () => Buffer.alloc(0), resize: () => { throw new Error('empty'); } }) });
  assert.equal((await broken('agentic-complex-ui://app/characters/si/portrait.png')).status, 404, 'an unreadable image');
});

test('uiServer makes a portrait again when its bytes change (a new package or an overlay file) or invalidateCharacters() is called', async () => {
  const dir = mkdtempSync(join(tmp, 'replace-'));
  const write = (bytes: string, overlay?: string) => writeLibrary(dir, [{ id: 'si',
    entries: { 'character.json': definition('si', { portrait: ref('ui/portrait.png') }), 'ui/portrait.png': bytes },
    ...(overlay !== undefined && { overlay: { 'ui/portrait.png': overlay } }) }]);
  const cat = write('v1-portrait');
  let renders = 0;
  const image = (bytes: Buffer): ArtImage => {
    renders += 1;
    const tag = bytes.toString();
    return { isEmpty: () => false, getSize: () => ({ width: 200, height: 200 }), toPNG: () => Buffer.from(`${tag}#${renders}`),
      resize: () => { throw new Error('not resized'); } };
  };
  const uiRoot = join(dir, 'root');
  mkdirSync(uiRoot, { recursive: true });
  const serve = uiServer(uiRoot, null, { bytes: (id, kind) => characterArt(cat, id, kind), image });
  const portrait = async () => (await serve('agentic-complex-ui://app/characters/si/portrait.png')).text();
  assert.equal(await portrait(), 'v1-portrait#1');
  assert.equal(await portrait(), 'v1-portrait#1', 'the same bytes skip image()');
  serve.invalidateCharacters?.();
  assert.equal(await portrait(), 'v1-portrait#2', 'invalidateCharacters clears cache');
  write('v2-longer-portrait');
  assert.equal(await portrait(), 'v2-longer-portrait#3', 'a replaced package');
  write('v2-longer-portrait', 'mine');
  assert.equal(await portrait(), 'mine#4', 'the overlay\'s portrait');
});

test('the scheme serves characters/<id>/looks/<look id>.png from the look pictures, 404 for one not drawn', async () => {
  const root = join(tmp, 'looks-root');
  mkdirSync(root, { recursive: true });
  const asked: string[] = [];
  const serve = uiServer(root, null, null, null, (id, look) => { asked.push(`${id}/${look}`); return look === 'mod 1' ? Buffer.from('png') : null; });
  const drawn = await serve('agentic-complex-ui://app/characters/si/looks/mod%201.png');
  assert.equal(drawn.status, 200);
  assert.equal(drawn.headers.get('Content-Type'), 'image/png');
  assert.equal(await drawn.text(), 'png');
  assert.equal((await serve('agentic-complex-ui://app/characters/si/looks/summer.png')).status, 404);
  assert.equal((await serve('agentic-complex-ui://app/characters/si/looks/summer.jpg')).status, 404);
  assert.equal((await uiServer(root)('agentic-complex-ui://app/characters/si/looks/mod%201.png')).status, 404, 'without look pictures');
  assert.deepEqual(asked, ['si/mod 1', 'si/summer']);
});
