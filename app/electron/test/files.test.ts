import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeAtomic } from '../src/main/files.ts';

test('writeAtomic writes through no file already at a guessable temporary name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'write-atomic-'));
  try {
    const other = join(dir, 'other.json');
    writeFileSync(other, 'kept');
    const target = join(dir, 'config.json');
    symlinkSync(other, `${target}.${process.pid}.tmp`);
    writeAtomic(target, 'new', 0o600);
    assert.equal(readFileSync(other, 'utf8'), 'kept');
    assert.equal(readFileSync(target, 'utf8'), 'new');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writeAtomic unlinks its temporary file when rename fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'write-atomic-err-'));
  try {
    const target = join(dir, 'as-dir');
    mkdirSync(target);
    writeFileSync(join(target, 'keep'), 'x');
    assert.throws(() => writeAtomic(target, 'payload', 0o600));
    assert.equal(existsSync(`${target}.${process.pid}.tmp`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
