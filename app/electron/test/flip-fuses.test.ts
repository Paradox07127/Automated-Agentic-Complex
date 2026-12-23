// tools/release/flip_fuses.mjs on a synthetic staged app: a fuse wire in @electron/fuses' format, never a real Electron.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

/** Sentinel, version byte 1, length byte, one ASCII '0'/'1' per fuse, between unrelated bytes. */
const wire = (fuses: string) => Buffer.concat([Buffer.alloc(4096, 0xcf), Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'),
  Buffer.from([1, fuses.length]), Buffer.from(fuses), Buffer.alloc(4096, 0xfa)]);

test('no other program can run code as the shipped app: RunAsNode, NODE_OPTIONS and --inspect are off, every other byte as it was', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fuses-')), app = join(root, 'A.app'), dir = join(app, 'Contents/Frameworks/Electron Framework.framework');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(dir, { recursive: true });
  // Electron 45's build/fuses/fuses.json5 defaults, in wire order.
  writeFileSync(join(dir, 'Electron Framework'), wire('101100011'));
  const result = spawnSync(process.execPath, [resolve(import.meta.dirname, '../../../tools/release/flip_fuses.mjs'), app], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(join(dir, 'Electron Framework')), wire('000000011'));
});
