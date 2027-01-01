import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crashOf } from '../src/main/native-crash.ts';

test('on macOS the crash is the system report\'s of that very process', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ips-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = (pid: number, offset: number) => `{"app_name":"efm"}\n${JSON.stringify({ pid, faultingThread: 1, exception: { signal: 'SIGSEGV' },
    usedImages: [{ name: 'efm' }, { name: 'libsystem_platform.dylib' }], threads: [{ frames: [] },
      { frames: [{ imageIndex: 1, imageOffset: 2884, symbol: '_platform_strlen' }, { imageIndex: 0, imageOffset: offset }] }] })}`;
  writeFileSync(join(dir, 'efm-2026-12-28-161543.ips'), report(7, 0x1a2b));
  writeFileSync(join(dir, 'efm-2026-12-28-161544.ips'), report(8, 0x99));
  // Another process got the same id before, and a report can be one that cannot be read.
  writeFileSync(join(dir, 'efm-2026-12-27-090000.ips'), report(7, 0x77));
  mkdirSync(join(dir, 'efm-2026-12-28-161545.ips'));
  const ended = { pid: 7, signal: 'SIGSEGV', log: '', from: 0 };
  assert.deepEqual(await crashOf('mac', '/x/efm', ended, dir), { type: 'SIGSEGV', at: ['libsystem_platform.dylib+0xb44', 'efm+0x1a2b'] });
  assert.equal(await crashOf('mac', '/x/efm', { ...ended, signal: null }, dir), null);
});

test('on Windows the crash is the one its own run printed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'crash-')), log = join(dir, 'avatar.log');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const crash = (offset: string) => `efw: crash exception code=0xC0000005 address=0x7FF6 module=efw.exe+${offset} read=0x0 thread=4\r\n`
    + `efw: crash stack=efw.exe+${offset} KERNEL32.DLL+0x17374 unknown\r\nefw: crash dump=efw-1.dmp\r\n`;
  writeFileSync(log, crash('0x1A2B') + crash('0x3C4D'));
  const from = crash('0x1A2B').length, ended = { pid: 7, signal: null, log, from: 0 };
  assert.deepEqual(await crashOf('windows', 'efw.exe', { ...ended, from }), { type: '0xC0000005', at: ['efw.exe+0x3c4d', 'KERNEL32.DLL+0x17374', 'unknown'] });
  assert.equal(await crashOf('windows', 'efw.exe', { ...ended, from: 2 * from }), null);
});
