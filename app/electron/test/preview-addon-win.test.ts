// The Windows preview addon (native/win/preview.cpp) in plain Node, built fresh into a temporary directory, against
// test/native/preview-fake-efw.cpp: a child with a shared texture of one colour, whose --read mode pulls the handle back out of
// this process and prints the texture's pixel. Windows only.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { buildPreviewAddonWin, vcvars } from '../native/win/build.mjs';
import type { WinAddon } from '../src/main/preview/pipe.ts';

const win = process.platform === 'win32';
const SKIP = win ? false : 'the Windows preview addon builds and runs on Windows only';
/** The fake's colour as r,g,b,a. */
const COLOR = '224,128,32,255';
let dir: string, addon: WinAddon, fakeEfw: string;

/** The fake efw built into `dir`. */
function buildFakeEfw(dir: string): string {
  const exe = join(dir, 'preview-fake-efw.exe');
  const script = join(dir, 'fake-efw.bat');
  writeFileSync(script, ['@echo off', `call "${vcvars()}" >nul || exit /b 1`,
    `cl /nologo /std:c++17 /O2 /EHsc /W4 /WX /utf-8 /DUNICODE /D_UNICODE "${join(import.meta.dirname, 'native', 'preview-fake-efw.cpp')}"`
      + ` /Fo"${dir}\\\\" /Fe"${exe}" /link d3d11.lib dxgi.lib || exit /b 1`].join('\r\n') + '\r\n');
  try {
    execFileSync('cmd.exe', ['/d', '/c', script], { cwd: dir, encoding: 'utf8', timeout: 300_000 });
  } catch (e) {
    const { stdout, stderr } = e as { stdout?: string; stderr?: string };
    throw new Error(`preview-fake-efw.cpp did not build:\n${stdout ?? ''}${stderr ?? ''}`);
  }
  return exe;
}

before(() => {
  if (!win) return;
  dir = mkdtempSync(join(tmpdir(), 'addon-win-'));
  buildPreviewAddonWin(join(dir, 'preview.node'));
  addon = createRequire(import.meta.url)(join(dir, 'preview.node')) as WinAddon;
  fakeEfw = buildFakeEfw(dir);
});

after(() => {
  if (!win) return;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  } catch {
    // The loaded addon stays until this process exits.
  }
});

test('a handle of the efw duplicated into this process is its texture, on an adapter the addon lists', { skip: SKIP, timeout: 60_000 }, async () => {
  const child = spawn(fakeEfw, ['--share'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const [line] = await once(child.stdout, 'data') as [Buffer];
  const [luid, shared] = line.toString().trim().split(' ');
  assert.ok(addon.adapters().some((a) => a.luid === luid && !a.software), line.toString());
  const efw = addon.openProcess(child.pid!)!;
  const handle = addon.duplicate(efw, Number(shared))!;
  assert.equal(addon.duplicate(efw, 0xfffffff0), null, 'a handle the efw does not have');
  child.stdin.end();
  await once(child, 'exit');
  const pixel = execFileSync(fakeEfw, ['--read', String(process.pid), String(handle)], { encoding: 'utf8', timeout: 30_000 }).trim();
  assert.equal(pixel, COLOR, 'the texture outlives the efw through the handle here');
  addon.close(handle);
  addon.close(efw);
});
