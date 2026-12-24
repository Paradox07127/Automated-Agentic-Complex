import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { regExe } from '../src/main/platform/registry.ts';

test('regExe writes, and removes, a named value beside the default one', { skip: process.platform !== 'win32' && 'runs reg.exe' }, async () => {
  const key = `HKCU\\Software\\Classes\\AppUserModelId\\local.agenticcomplex.test-${randomUUID()}`, registry = regExe();
  const read = (...which: string[]) => execFileSync('reg.exe', ['query', key, ...which], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  await registry.set(key, 'a name with spaces', 'DisplayName');
  try {
    await registry.set(key, 'default');
    assert.match(read('/v', 'DisplayName'), /DisplayName\s+REG_SZ\s+a name with spaces/);
    assert.match(read('/ve'), /REG_SZ\s+default/);
  } finally {
    await registry.remove(key);
  }
  assert.throws(() => read());
});
