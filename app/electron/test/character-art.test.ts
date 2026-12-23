import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { characterArt } from '../src/main/ops/character.ts';
import { type ArtImage, uiServer } from '../src/main/ui-scheme.ts';
import { writeLibrary } from './character-package.ts';

test('a character\'s portrait is the replaced package\'s or the overlay\'s after the roster changed, and never a file outside her package', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'art-')), dir = join(tmp, 'library');
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  writeFileSync(join(tmp, 'secret.png'), 'secret');
  const write = (file: string, bytes: string, overlay?: string) => writeLibrary(dir, [{ id: 'si',
    entries: { 'character.json': { id: 'si', display: { name: { 'zh-Hans': 'si' } }, components: { ui: { portrait: { file } } } }, 'ui/portrait.png': bytes },
    ...(overlay !== undefined && { overlay: { 'ui/portrait.png': overlay } }) }]);
  const catalog = write('ui/portrait.png', 'first');
  const image = (bytes: Buffer): ArtImage => ({ isEmpty: () => false, getSize: () => ({ width: 200, height: 200 }), toPNG: () => bytes,
    resize: () => { throw new Error('not resized'); } });
  const serve = uiServer(tmp, null, { bytes: (id, kind) => characterArt(catalog, id, kind), image });
  const portrait = async () => {
    serve.invalidateCharacters();
    const reply = await serve('agentic-complex-ui://app/characters/si/portrait.png');
    return reply.status === 200 ? reply.text() : reply.status;
  };
  assert.equal(await portrait(), 'first');
  write('ui/portrait.png', 'a longer second');
  assert.equal(await portrait(), 'a longer second');
  write('ui/portrait.png', 'a longer second', 'mine');
  assert.equal(await portrait(), 'mine');
  write('../../../../secret.png', 'x');
  assert.equal(await portrait(), 404);
});
