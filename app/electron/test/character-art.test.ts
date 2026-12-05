// The scheme's `characters/<id>/<kind>.png`, over a library in a temporary directory.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CSP } from '../src/common/ui.ts';
import { characterArt } from '../src/main/ops/character.ts';
import { type ArtImage, uiServer } from '../src/main/ui-scheme.ts';

const tmp = mkdtempSync(join(tmpdir(), 'art-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const library = join(tmp, 'library');
const catalog = join(library, 'current.json');
writeFileSync(join(tmp, 'secret.png'), 'secret');

const ref = (file: string) => ({ file });

/** A package `id` whose `components.ui` is `ui`; `files` are written under it. */
function pack(id: string, files: Record<string, string>, ui: (r: Record<string, ReturnType<typeof ref>>) => Record<string, unknown>) {
  const refs: Record<string, ReturnType<typeof ref>> = {};
  for (const [file, bytes] of Object.entries(files)) {
    mkdirSync(join(library, id, file, '..'), { recursive: true });
    writeFileSync(join(library, id, file), bytes);
    refs[file] = ref(file);
  }
  mkdirSync(join(library, id), { recursive: true });
  const components = { ui: ui(refs) };
  writeFileSync(join(library, id, 'character.json'), JSON.stringify({ id, display: { name: { 'zh-Hans': id } }, components }));
}

pack('si', { 'ui/head.png': 'head', 'ui/portrait.png': 'portrait', 'ui/background.png': 'background' },
  (r) => ({ head: r['ui/head.png'], portrait: r['ui/portrait.png'], background: r['ui/background.png'] }));
pack('ember', {}, () => ({ head: ref('../../secret.png'), portrait: ref('/etc/hosts') }));
pack('yvonne', { 'ui/head.png': 'head' }, (r) => ({ head: r['ui/head.png'] }));
rmSync(join(library, 'yvonne', 'ui', 'head.png'));
writeFileSync(catalog, JSON.stringify({ schema: 'endfield-character-library/v1', characters: ['si', 'ember', 'yvonne'].map((id) => ({ id, definition: { file: `${id}/character.json` } })) }));

test('the scheme serves the head as it is and the portrait at most 1024 pixels on its longest side, once per character', () => {
  const root = join(tmp, 'dist');
  mkdirSync(root, { recursive: true });
  const images: string[] = [];
  const image = (file: string): ArtImage => {
    images.push(file);
    return {
      isEmpty: () => false, getSize: () => ({ width: 2048, height: 3072 }), toPNG: () => Buffer.from('full'),
      resize: (o) => ({ toPNG: () => Buffer.from(`${o.width}x${o.height} ${o.quality}`) }),
    };
  };
  const serve = uiServer(root, null, { file: (id, kind) => characterArt(catalog, id, kind), image });
  const head = serve('agentic-complex-ui://app/characters/si/head.png');
  assert.equal(head.status, 200);
  assert.equal(head.headers['Content-Type'], 'image/png');
  assert.equal(head.headers['Content-Security-Policy'], CSP);
  assert.equal(head.headers['Content-Length'], '4');
  assert.equal(head.body.toString(), 'head');
  assert.equal(serve('agentic-complex-ui://app/characters/si/portrait.png').body.toString(), '683x1024 best');
  assert.equal(serve('agentic-complex-ui://app/characters/si/portrait.png').status, 200);
  assert.deepEqual(images, [join(realpathSync(library), 'si', 'ui', 'portrait.png')], 'the downscaled portrait is kept');
  for (const url of [
    'agentic-complex-ui://app/characters/yvonne/head.png',
    'agentic-complex-ui://app/characters/ember/head.png',
    'agentic-complex-ui://app/characters/si/head.jpg',
    'agentic-complex-ui://app/characters/si/face.png',
    'agentic-complex-ui://app/characters/si/background.png',
    'agentic-complex-ui://app/characters/si/ui/head.png',
    'agentic-complex-ui://app/characters/..%2Fsecret/head.png',
    'agentic-complex-ui://app/characters/%2E%2E/head.png',
    'agentic-complex-ui://other/characters/si/head.png',
  ]) {
    const r = serve(url);
    assert.equal(r.status, 404, url);
    assert.equal(r.body.length, 0, url);
    assert.equal(r.headers['Content-Security-Policy'], CSP, url);
  }
  const small = uiServer(root, null, { file: (id, kind) => characterArt(catalog, id, kind),
    image: () => ({ isEmpty: () => false, getSize: () => ({ width: 300, height: 200 }), toPNG: () => Buffer.from('small'),
      resize: () => { throw new Error('not resized'); } }) });
  assert.equal(small('agentic-complex-ui://app/characters/si/portrait.png').body.toString(), 'small');
  const broken = uiServer(root, null, { file: (id, kind) => characterArt(catalog, id, kind),
    image: () => ({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }), toPNG: () => Buffer.alloc(0), resize: () => { throw new Error('empty'); } }) });
  assert.equal(broken('agentic-complex-ui://app/characters/si/portrait.png').status, 404, 'an unreadable image');
});

test('uiServer invalidates cached portraits when replaced on disk or invalidateCharacters() is called', () => {
  const dir = mkdtempSync(join(tmp, 'replace-'));
  const cat = join(dir, 'current.json');
  const write = (bytes: string) => {
    mkdirSync(join(dir, 'si/ui'), { recursive: true });
    writeFileSync(join(dir, 'si/ui/portrait.png'), bytes);
    const inv = ref('ui/portrait.png');
    writeFileSync(cat, JSON.stringify({ schema: 'endfield-character-library/v1',
      characters: [{ id: 'si', definition: { file: 'si/character.json' } }] }));
    writeFileSync(join(dir, 'si/character.json'), JSON.stringify({ id: 'si', display: { name: { 'zh-Hans': 'si' } },
      components: { ui: { portrait: inv } } }));
  };
  write('v1-portrait');
  let renders = 0;
  const image = (file: string): ArtImage => {
    renders += 1;
    const tag = readFileSync(file, 'utf8');
    return { isEmpty: () => false, getSize: () => ({ width: 200, height: 200 }), toPNG: () => Buffer.from(`${tag}#${renders}`),
      resize: () => { throw new Error('not resized'); } };
  };
  const uiRoot = join(dir, 'root');
  mkdirSync(uiRoot, { recursive: true });
  const serve = uiServer(uiRoot, null, { file: (id, kind) => characterArt(cat, id, kind), image });
  assert.equal(serve('agentic-complex-ui://app/characters/si/portrait.png').body.toString(), 'v1-portrait#1');
  assert.equal(serve('agentic-complex-ui://app/characters/si/portrait.png').body.toString(), 'v1-portrait#1', 'cache hit skips image()');
  serve.invalidateCharacters?.();
  assert.equal(serve('agentic-complex-ui://app/characters/si/portrait.png').body.toString(), 'v1-portrait#2', 'invalidateCharacters clears cache');
  write('v2-longer-portrait');
  assert.equal(serve('agentic-complex-ui://app/characters/si/portrait.png').body.toString(), 'v2-longer-portrait#3', 'changed file stats invalidate cache');
});
