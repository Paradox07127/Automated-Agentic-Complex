import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { loadCatalogCharacter } from '../src/main/catalog.ts';
import { CharacterPackage, heldIndexes, MAX_CD_BYTES, PackageError } from '../src/main/character-package.ts';
import { packageBytes, writePackage } from './character-package.ts';

const tmp = mkdtempSync(join(tmpdir(), 'catalog-helper-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

test('a package file reads each entry at its offset, its overlay\'s files first', () => {
  const file = join(tmp, 'p.acchar'), overlay = join(tmp, 'overlay');
  writePackage(file, { 'character.json': { id: 'a' }, 'ui/head.png': 'head', 'b/c.bin': Buffer.alloc(33, 7) });
  mkdirSync(join(overlay, 'ui'), { recursive: true });
  writeFileSync(join(overlay, 'ui', 'head.png'), 'mine!');
  writeFileSync(join(overlay, 'added.json'), '{}');
  const bare = CharacterPackage.open(file);
  assert.equal(bare.read('ui/head.png').toString(), 'head');
  assert.deepEqual(bare.read('b/c.bin'), Buffer.alloc(33, 7));
  assert.equal(bare.bytes(), 10 + 4 + 33);
  const pkg = CharacterPackage.open(file, overlay);
  assert.equal(pkg.read('ui/head.png').toString(), 'mine!');
  assert.equal(pkg.read('added.json').toString(), '{}');
  assert.ok(pkg.has('added.json') && pkg.has('character.json') && !pkg.has('missing.json') && !pkg.has('../x'));
  assert.equal(pkg.bytes(), 10 + 5 + 33 + 2);
  assert.throws(() => pkg.read('missing.json'), PackageError);
  assert.throws(() => pkg.read('../p.acchar'), PackageError);
  assert.equal(CharacterPackage.open(file, join(tmp, 'no-overlay')).read('ui/head.png').toString(), 'head', 'an absent overlay');
  // Opened again after it was replaced: the new file's entries.
  writePackage(file, { 'character.json': { id: 'b' } });
  assert.equal(CharacterPackage.open(file).read('character.json').toString(), '{"id":"b"}');
});

test('a broken local header fails only the read of its entry', () => {
  const file = join(tmp, 'local.acchar');
  const bytes = packageBytes({ 'a.json': '{"a":1}', 'b.bin': Buffer.alloc(40, 1) });
  // b.bin's local header follows a.json's data; its signature is the second one in the file.
  const second = bytes.indexOf(Buffer.from([0x50, 0x4b, 3, 4]), 4);
  bytes.write('XXXX', second, 'latin1');
  writeFileSync(file, bytes);
  const pkg = CharacterPackage.open(file);
  assert.equal(pkg.read('a.json').toString(), '{"a":1}');
  assert.throws(() => pkg.read('b.bin'), /broken local header: b.bin/);
});

test('packages enforce size caps on central directory and read entries before allocating', () => {
  const bytes = packageBytes({ 'character.json': '{"id":"a"}' });
  const oversizedCd = Buffer.from(bytes);
  // EOCD is the last 22 bytes: offset +12 is cdSize (uint32 LE).
  oversizedCd.writeUInt32LE(MAX_CD_BYTES + 1, oversizedCd.length - 22 + 12);
  const badCdFile = join(tmp, 'huge-cd.acchar');
  writeFileSync(badCdFile, oversizedCd);
  assert.throws(() => CharacterPackage.open(badCdFile), /central directory too large/);

  const smallFile = join(tmp, 'capped.acchar');
  const overlay = join(tmp, 'capped-overlay');
  writePackage(smallFile, { 'character.json': '{"id":"a","pad":"0123456789"}' });
  const pkg = CharacterPackage.open(smallFile);
  assert.throws(() => pkg.read('character.json', 8), /entry too large: character\.json/);
  assert.equal(pkg.read('character.json', 64).toString('utf8'), '{"id":"a","pad":"0123456789"}');

  mkdirSync(overlay, { recursive: true });
  writeFileSync(join(overlay, 'character.json'), '{"id":"overlay-larger-than-8"}');
  const withOverlay = CharacterPackage.open(smallFile, overlay);
  assert.throws(() => withOverlay.read('character.json', 8), /entry too large: character\.json/);
});

test('packages replaced and removed in a library leave no index held: after many swaps only the catalog\'s packages and other libraries\' stay', () => {
  const library = (name: string) => {
    const root = join(tmp, name);
    mkdirSync(join(root, 'packages', 'a'), { recursive: true });
    const catalog = join(root, 'current.json');
    const publish = (versions: string[]) => {
      for (const v of versions) writePackage(join(root, 'packages', 'a', `${v}.acchar`), { 'character.json': { id: 'a' } });
      writeFileSync(catalog, JSON.stringify({ characters: versions.map((v) => ({ id: 'a', version: v, package: `packages/a/${v}.acchar` })) }));
      return loadCatalogCharacter(catalog, 'a');
    };
    return { root, catalog, publish };
  };
  const other = library('other-library');
  other.publish(['1.0.0']);
  const held = heldIndexes();
  const mine = library('swapped-library');
  for (let n = 0; n < 12; n += 1) {
    const version = `1.0.${n}`;
    assert.equal(mine.publish([version])!.json.id, 'a');
    rmSync(join(mine.root, 'packages', 'a', `1.0.${n - 1}.acchar`), { force: true });
  }
  assert.equal(heldIndexes(), held + 1);
  // A catalog that lists no package drops this library's index; the other library's is kept and still reads.
  writeFileSync(mine.catalog, JSON.stringify({ characters: [] }));
  assert.equal(loadCatalogCharacter(mine.catalog, 'a'), null);
  assert.equal(heldIndexes(), held);
  assert.equal(loadCatalogCharacter(other.catalog, 'a')!.json.id, 'a');
  assert.equal(heldIndexes(), held);
});
