import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CharacterPackage } from '../src/main/character-package.ts';
import { packageBytes, writePackage } from './character-package.ts';

test('a package reads each entry, its overlay\'s files first, and nothing outside it; a replaced file and a broken entry are told apart', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'catalog-')), file = join(tmp, 'p.acchar'), overlay = join(tmp, 'overlay');
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  writePackage(file, { 'character.json': { id: 'a' }, 'ui/head.png': 'head', 'b/c.bin': Buffer.alloc(33, 7) });
  mkdirSync(join(overlay, 'ui'), { recursive: true });
  writeFileSync(join(overlay, 'ui', 'head.png'), 'mine!');
  const bare = CharacterPackage.open(file, join(tmp, 'no-overlay')), pkg = CharacterPackage.open(file, overlay);
  assert.deepEqual([bare.read('ui/head.png').toString(), bare.read('b/c.bin'), bare.bytes()], ['head', Buffer.alloc(33, 7), 47]);
  assert.deepEqual([pkg.read('ui/head.png').toString(), pkg.bytes()], ['mine!', 48]);
  assert.throws(() => pkg.read('../p.acchar'), /not allowed/);
  writePackage(file, { 'character.json': { id: 'b' } });
  assert.equal(CharacterPackage.open(file).read('character.json').toString(), '{"id":"b"}');
  const bytes = packageBytes({ 'a.json': '{"a":1}', 'b.bin': Buffer.alloc(40, 1) });
  bytes.write('XXXX', bytes.indexOf(Buffer.from([0x50, 0x4b, 3, 4]), 4), 'latin1');
  writeFileSync(file, bytes);
  const broken = CharacterPackage.open(file);
  assert.equal(broken.read('a.json').toString(), '{"a":1}');
  assert.throws(() => broken.read('b.bin'), /broken local header/);
});
