import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { saveAt, writeAtomic } from '../src/main/files.ts';

test('a write that fails leaves no temporary file behind', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'write-atomic-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'config.json'));
  assert.throws(() => writeAtomic(join(dir, 'config.json'), 'new'));
  assert.deepEqual(readdirSync(dir), ['config.json']);
});

test('writeAtomic writes through no file already at its temporary name', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'write-atomic-')), other = join(dir, 'other.json'), target = join(dir, 'config.json');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(other, 'kept');
  linkSync(other, `${target}.${process.pid}.tmp`);
  writeAtomic(target, 'new', 0o600);
  assert.deepEqual([readFileSync(other, 'utf8'), readFileSync(target, 'utf8')], ['kept', 'new']);
});

test('two saves of one file at once leave the later one whole', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'save-at-')), path = join(dir, 'export.json');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await Promise.all([saveAt(path, Buffer.alloc(8 << 20, 'a')), saveAt(path, Buffer.from('later'))]);
  const kept = readFileSync(path);
  assert.deepEqual([kept.length, kept.subarray(0, 5).toString()], [5, 'later']);
});
