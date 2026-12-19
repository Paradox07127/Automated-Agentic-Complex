import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CatalogError, ConfigError } from '../src/common/config.ts';
import { loadCatalogCharacter, parseJsonObject, readCatalogDocument } from '../src/main/catalog.ts';
import { CharacterPackage, entryNameOk, MAX_CD_BYTES, PackageError } from '../src/main/character-package.ts';
import { packageBytes, writeLibrary, writePackage } from './character-package.ts';

const tmp = mkdtempSync(join(tmpdir(), 'catalog-helper-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

test('parseJsonObject distinguishes syntax errors from non-object JSON', () => {
  assert.deepEqual(parseJsonObject('{"id":"a"}'), { id: 'a' });
  assert.throws(() => parseJsonObject('{bad'), ConfigError);
  assert.throws(() => parseJsonObject('[]', () => new CatalogError('not_object')), { message: 'not_object' });
});

test('entry names keep container.py\'s rule', () => {
  for (const name of ['character.json', 'ui/head.png', 'graph/passes/a-b_c.1/x.bin']) assert.ok(entryNameOk(name), name);
  for (const name of ['', '/abs', 'a//b', 'a/../b', '..', './a', 'a\\b', 'ä.json', 'a b', 'x'.repeat(121)]) assert.ok(!entryNameOk(name), name);
});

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

test('a file that is no package is refused: no zip, a compressed entry, a bad name, an entry past the end', () => {
  const bad = (name: string, bytes: Buffer) => {
    const file = join(tmp, `${name}.acchar`);
    writeFileSync(file, bytes);
    assert.throws(() => CharacterPackage.open(file), PackageError, name);
  };
  bad('empty', Buffer.alloc(0));
  bad('text', Buffer.from('not a zip at all, only text that is long enough'));
  const good = packageBytes({ 'a.json': '{}' });
  const cd = good.readUInt32LE(good.length - 6);
  const deflated = Buffer.from(good);
  deflated.writeUInt16LE(8, cd + 10);
  bad('deflated', deflated);
  const encrypted = Buffer.from(good);
  encrypted.writeUInt16LE(encrypted.readUInt16LE(cd + 8) | 1, cd + 8);
  bad('encrypted', encrypted);
  const long = Buffer.from(good);
  long.writeUInt32LE(1 << 20, cd + 20);
  long.writeUInt32LE(1 << 20, cd + 24);
  bad('long', long);
  bad('name', packageBytes({ 'a b.json': '{}' }));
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

test('a v2 catalog\'s entries name their package file; other rows are skipped and another schema is refused', () => {
  const library = join(tmp, 'library');
  const catalog = writeLibrary(library, [
    { id: 'aster', entries: { 'character.json': { id: 'aster', version: '1.2.0' } }, overlay: { 'character.json': { id: 'aster', version: '1.2.0', mine: true } } },
  ], { default_character: 'aster' });
  const doc = JSON.parse(readFileSync(catalog, 'utf8')) as { characters: unknown[] };
  doc.characters.push({ id: 'birch', version: '1.0.0', package: 'packages/aster/1.0.0.acchar' }, { id: 'cedar', version: '1.0.0', package: '../x.acchar' },
    { id: 'aster', version: '2.0.0', package: 'packages/aster/2.0.0.acchar' }, { id: 'dawn', version: '1.0.0', package: 'packages/dawn/1.0.0-2.acchar' });
  writeFileSync(catalog, JSON.stringify(doc));
  const read = readCatalogDocument(catalog);
  assert.deepEqual(read.entries, [{ id: 'aster', version: '1.2.0', package: 'packages/aster/1.2.0.acchar' },
    { id: 'dawn', version: '1.0.0', package: 'packages/dawn/1.0.0-2.acchar' }]);
  assert.equal(read.defaultCharacter, 'aster');
  const aster = loadCatalogCharacter(catalog, 'aster')!;
  assert.equal(aster.package.path, join(library, 'packages', 'aster', '1.2.0.acchar'));
  assert.equal(aster.package.overlay, join(library, 'user', 'aster', '1.2.0'));
  assert.equal(aster.json.mine, true, 'the overlay\'s character.json');
  assert.equal(loadCatalogCharacter(catalog, 'nobody'), null);
  writeFileSync(catalog, JSON.stringify({ ...doc, schema: 'endfield-character-library/v1' }));
  assert.throws(() => readCatalogDocument(catalog), { message: 'unsupported_catalog_schema' });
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
