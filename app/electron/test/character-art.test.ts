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
