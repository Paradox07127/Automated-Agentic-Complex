// The scheme's `characters/<id>/<kind>.png`, over a library in a temporary directory.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { characterArt } from '../src/main/ops/character.ts';
import { type ArtImage, uiServer } from '../src/main/ui-scheme.ts';
import { writeLibrary } from './character-package.ts';

const tmp = mkdtempSync(join(tmpdir(), 'art-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
writeFileSync(join(tmp, 'secret.png'), 'secret');

const ref = (file: string) => ({ file });
const definition = (id: string, ui: Record<string, unknown>) => ({ id, display: { name: { 'zh-Hans': id } }, components: { ui } });

test('uiServer answers a cached portrait without reading the package', async () => {
  const uiRoot = mkdtempSync(join(tmp, 'hit-'));
  let reads = 0;
  const image = (bytes: Buffer): ArtImage => ({ isEmpty: () => false, getSize: () => ({ width: 200, height: 200 }),
    toPNG: () => bytes, resize: () => { throw new Error('not resized'); } });
  const serve = uiServer(uiRoot, null, { bytes: () => { reads += 1; return Buffer.from('p'); }, image });
  const portrait = async () => (await serve('agentic-complex-ui://app/characters/si/portrait.png')).text();
  assert.equal(await portrait(), 'p');
  assert.equal(await portrait(), 'p');
  assert.equal(reads, 1, 'a cache hit reads no bytes');
  serve.invalidateCharacters();
  assert.equal(await portrait(), 'p');
  assert.equal(reads, 2, 'invalidateCharacters makes the next request read again');
});

test('uiServer makes a portrait again from a new package or an overlay file after invalidateCharacters()', async () => {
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
  serve.invalidateCharacters();
  assert.equal(await portrait(), 'v1-portrait#2', 'invalidateCharacters clears cache');
  write('v2-longer-portrait');
  serve.invalidateCharacters();
  assert.equal(await portrait(), 'v2-longer-portrait#3', 'a replaced package');
  write('v2-longer-portrait', 'mine');
  serve.invalidateCharacters();
  assert.equal(await portrait(), 'mine#4', 'the overlay\'s portrait');
  // A portrait entry that climbs from the overlay directory to the decoy beside the library.
  writeLibrary(dir, [{ id: 'esc', entries: { 'character.json': definition('esc', { portrait: ref('../../../../secret.png') }) },
    overlay: { 'ui/x.png': 'x' } }]);
  serve.invalidateCharacters();
  assert.equal((await serve('agentic-complex-ui://app/characters/esc/portrait.png')).status, 404);
});
