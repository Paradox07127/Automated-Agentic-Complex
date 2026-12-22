// A portable copy's notification registration (src/main/platform/windows-notifications.ts), and regExe's named values under a
// throwaway key on Windows.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type RegistryPort, regExe } from '../src/main/browser-host.ts';
import { NOTIFICATION_KEYS, portableWindowsCopy, registerNotifications } from '../src/main/platform/windows-notifications.ts';

test('only a Velopack portable copy counts as portable: not the installed app, a dev run or macOS', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'portable-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const executable = join(root, 'current', 'Agentic Complex.exe');
  mkdirSync(join(root, 'current'));
  writeFileSync(join(root, 'Update.exe'), '');
  assert.equal(portableWindowsCopy(executable, 'windows'), false, 'installed');
  writeFileSync(join(root, '.portable'), '');
  assert.equal(portableWindowsCopy(executable, 'windows'), true);
  assert.equal(portableWindowsCopy(executable, 'mac'), false);
  assert.equal(portableWindowsCopy(join(root, 'node_modules', 'electron', 'dist', 'electron.exe'), 'windows'), false, 'dev run');
});

test('the registration writes the name and an existing icon, and a refused write is logged, not thrown', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'notify-key-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const icon = join(root, 'AppIcon.png'), written: string[][] = [], lines: string[] = [];
  const registry: RegistryPort = { set: async (key, value, name) => { written.push([key, name ?? '', value]); }, remove: async () => {} };
  const options = { id: 'test.app', name: 'Agentic Complex', icon, registry, log: (l: string) => { lines.push(l); } };
  const key = 'HKCU\\Software\\Classes\\AppUserModelId\\test.app';
  await registerNotifications(options);
  assert.deepEqual(written, [[key, 'DisplayName', 'Agentic Complex']]);
  writeFileSync(icon, '');
  written.length = 0;
  await registerNotifications(options);
  assert.deepEqual(written, [[key, 'DisplayName', 'Agentic Complex'], [key, 'IconUri', icon]]);
  assert.deepEqual(lines, []);
  await registerNotifications({ ...options, registry: { ...registry, set: async () => { throw new Error('denied'); } } });
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /denied/);
});

test('regExe writes a named value beside the default one', { skip: process.platform !== 'win32' && 'runs reg.exe' }, async () => {
  const key = `${NOTIFICATION_KEYS}\\local.agenticcomplex.test-${randomUUID()}`, registry = regExe();
  const read = (...which: string[]) => execFileSync('reg.exe', ['query', key, ...which], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  await registry.set(key, 'a name with spaces', 'DisplayName');
  try {
    await registry.set(key, 'default');
    assert.match(read('/v', 'DisplayName'), /DisplayName\s+REG_SZ\s+a name with spaces/);
    assert.match(read('/ve'), /REG_SZ\s+default/);
  } finally {
    await registry.remove(key);
  }
  assert.throws(() => execFileSync('reg.exe', ['query', key], { stdio: 'ignore', windowsHide: true, timeout: 30_000 }));
});
