import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { savesDone, saveAt, writeAtomic } from '../src/main/files.ts';
import { sleep } from './wait.ts';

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
  await Promise.all([saveAt(path, (temp) => writeFile(temp, Buffer.alloc(8 << 20, 'a'))), saveAt(path, (temp) => writeFile(temp, 'later'))]);
  assert.deepEqual([readFileSync(path, 'utf8'), readdirSync(dir)], ['later', ['export.json']]);
});

test('the file a save replaces stays whole until the new one is, which the quit waits for; a save that fails costs nothing', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'save-at-')), path = join(dir, 'export.json'), slow = Promise.withResolvers<void>();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path, 'old');
  await assert.rejects(saveAt(path, async (temp) => {
    await writeFile(temp, 'ne');
    throw new Error('ENOSPC');
  }), /ENOSPC/);
  assert.deepEqual([readFileSync(path, 'utf8'), readdirSync(dir)], ['old', ['export.json']]);
  void saveAt(path, async (temp) => {
    await writeFile(temp, 'ne');
    await slow.promise;
    await writeFile(temp, 'new');
  });
  let quit = false;
  const saved = savesDone().then(() => { quit = true; });
  await sleep(50);
  assert.deepEqual([readFileSync(path, 'utf8'), quit], ['old', false]);
  slow.resolve();
  await saved;
  assert.equal(readFileSync(path, 'utf8'), 'new');
});
