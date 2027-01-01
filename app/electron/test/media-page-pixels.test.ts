// The media page in a hidden Electron window on a drawn desktop: which changes of the screen the model gets a new picture of.
// Only Chromium's own canvas tells: a change that the comparison loses leaves the model with the old picture, and it is told that nothing changed.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { build, type BuildOptions } from 'esbuild';
import type { Given } from './media-page-driver.ts';

const ROOT = resolve(import.meta.dirname, '..'), PATH_FILE = join(ROOT, 'node_modules/electron/path.txt');

test('a tick, a full stop, a pale row, a lone l that comes or goes, at once when it has stood for a while, and a moved text caret each give a new picture, a still screen and a blink of the caret do not, only a menu counts as large, and a busy page is no slower', {
  skip: existsSync(PATH_FILE) ? false : 'no Electron runtime; run node node_modules/electron/install.js' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mpp-'));
  try {
    const shared: BuildOptions = { bundle: true, platform: 'node', target: 'node24', external: ['electron'], logLevel: 'warning' };
    await build({ ...shared, entryPoints: [join(ROOT, 'test/media-page-driver.ts')], format: 'esm', outfile: join(dir, 'main.mjs') });
    await build({ ...shared, entryPoints: [join(ROOT, 'src/preload/index.ts')], format: 'cjs', outfile: join(dir, 'preload.cjs') });
    const binary = join(ROOT, 'node_modules/electron/dist', readFileSync(PATH_FILE, 'utf8').trim()), out = join(dir, 'given.json');
    await promisify(execFile)(binary, [join(dir, 'main.mjs'), join(dir, 'preload.cjs'), join(dir, 'data'), out], { timeout: 60_000 });
    const { squares, told, busy } = JSON.parse(readFileSync(out, 'utf8')) as Given;
    const given = Object.keys(squares).filter(step => squares[step as keyof typeof squares] !== null);
    assert.deepEqual(given, ['tick', 'stop', 'row', 'letter', 'gone', 'caret', 'down', 'stays', 'erased', 'bar', 'ring', 'menu']);
    assert.deepEqual(told, given.slice(0, -3), 'the page tells of each once, by itself');
    // MOVING in agent/agentd/live/turn.py.
    assert.deepEqual(given.slice(-3).filter(step => squares[step as keyof typeof squares]! >= 18), ['menu'], JSON.stringify(squares));
    assert.ok(busy < 500, `a picture of a page that is never idle took ${Math.round(busy)} ms`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
