import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, relative } from 'node:path';
import { after, test } from 'node:test';
import { CatalogError, ConfigError } from '../src/common/config.ts';
import {
  containedPackagePath, containedPath, containedRealPath, loadCatalogCharacter, matchesCatalogPublication, parseJsonObject, readCatalogDocument, readCatalogEntry,
} from '../src/main/catalog.ts';

const SYMLINKS = process.platform === 'win32' ? 'symbolic links need a privilege on Windows' : false;
const tmp = mkdtempSync(join(tmpdir(), 'catalog-helper-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

test('containedPath rejects escaping paths and accepts paths inside base', () => {
  const base = join(tmp, 'base');
  assert.equal(containedPath(base, 'a/character.json'), join(base, 'a', 'character.json'));
  assert.throws(() => containedPath(base, '../secret.json'), CatalogError);
  assert.throws(() => containedPath(base, '/etc/passwd'), CatalogError);
  assert.throws(() => containedPath(base, '.'), CatalogError);
});

test('containedPath and containedRealPath accept a child of a filesystem root', () => {
  // The root of the temporary directory's own drive: on Windows the working directory may be on another one.
  const root = parse(realpathSync(tmp)).root;
  assert.equal(containedPath(root, 'a/character.json'), join(root, 'a', 'character.json'));
  const file = join(tmp, 'at-root.json');
  writeFileSync(file, '{}');
  const real = realpathSync(file);
  assert.equal(containedRealPath(root, relative(realpathSync(root), real)), real);
});

test('parseJsonObject distinguishes syntax errors from non-object JSON', () => {
  assert.deepEqual(parseJsonObject('{"id":"a"}'), { id: 'a' });
  assert.throws(() => parseJsonObject('{bad'), ConfigError);
  assert.throws(() => parseJsonObject('[]', () => new CatalogError('not_object')), { message: 'not_object' });
});

test('readCatalogDocument, readCatalogEntry and loadCatalogCharacter read valid definitions and reject missing/escaping ones', () => {
  const dir = join(tmp, 'lib');
  mkdirSync(join(dir, 'a'), { recursive: true });
  writeFileSync(join(dir, 'a', 'character.json'), JSON.stringify({ id: 'a', display: { name: { 'zh-Hans': '甲' } } }));
  const catalog = join(dir, 'current.json');
  writeFileSync(catalog, JSON.stringify({
    schema: 'endfield-character-library/v1',
    characters: [
      { id: 'a', definition: { file: 'a/character.json' } },
      { id: 'missing', definition: { file: 'missing/character.json' } },
      { id: 'escape', definition: { file: '../escape.json' } },
    ],
  }));
  const doc = readCatalogDocument(catalog);
  assert.equal(doc.entries.length, 3);
  assert.equal(loadCatalogCharacter(catalog, 'unknown'), null);
  const loaded = loadCatalogCharacter(catalog, 'a')!;
  assert.equal(loaded.pkgDir, join(dir, 'a'));
  assert.deepEqual(loaded.json.id, 'a');
  assert.throws(() => readCatalogEntry(doc.root, doc.entries[1]!), { message: 'missing_or_escaping_file' });
  assert.throws(() => readCatalogEntry(doc.root, doc.entries[2]!), { message: 'missing_or_escaping_file' });
});

test('one catalog snapshot projects complete legacy-safe definition references and serves publication readback', () => {
  const catalog = join(tmp, 'metadata.json'), revision = 'a'.repeat(64);
  const pinned = { file: 'packages/si/1.0.0/character.json', sha256: 'b'.repeat(64), byte_count: 42 };
  const old = { file: 'packages/cedar/character.json' };
  const invalid = { file: 'packages/alder/character.json', sha256: pinned.sha256 + '\n', byte_count: 42 };
  writeFileSync(catalog, JSON.stringify({ schema: 'endfield-character-library/v1', revision,
    characters: [{ id: 'si', definition: pinned }, { id: 'cedar', definition: old }, { id: 'alder', definition: invalid }] }));
  const doc = readCatalogDocument(catalog);
  assert.equal(doc.revision, revision);
  assert.deepEqual(doc.entries, [
    { id: 'si', definition: pinned.file, definitionRef: pinned },
    { id: 'cedar', definition: old.file },
    { id: 'alder', definition: invalid.file },
  ]);
  assert.equal(matchesCatalogPublication(catalog, revision, 'si', pinned), true);
  assert.equal(matchesCatalogPublication(catalog, revision, 'si', { ...pinned, byte_count: 41 }), false);
  assert.equal(matchesCatalogPublication(catalog, revision, 'none', null), true);
  assert.equal(matchesCatalogPublication(catalog, revision, 'cedar', null), false);
});

test('containedRealPath and containedPackagePath reject symlinks escaping or inside packages', { skip: SYMLINKS }, () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'catalog-sym-')));
  try {
    const pkg = join(dir, 'pkg');
    const outside = join(dir, 'outside');
    mkdirSync(pkg, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.json'), '{"ok":true}');
    symlinkSync(join(outside, 'secret.json'), join(pkg, 'link.json'));
    assert.throws(() => containedRealPath(pkg, 'link.json', () => new Error('escaped')), { message: 'escaped' });
    assert.throws(() => containedPackagePath(pkg, 'link.json'), { message: 'runtime_symlink' });
    assert.throws(() => containedPackagePath(pkg, '../outside/secret.json'), { message: 'escaping_or_executable_path' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
