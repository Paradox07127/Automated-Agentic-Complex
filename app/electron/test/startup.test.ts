import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startupWindow } from '../src/main/main-window.ts';
import { activateRole, blockedStartupRole } from '../src/main/role-recovery.ts';
import { lastCharacter, saveLastCharacter } from '../src/main/placement/store.ts';

test('a launch never leaves the user with nothing on screen: a config error, a first run and an empty library each open a window', () => {
  for (const [configError, characters, onboardingDone, open] of [[true, 0, false, 'main'], [false, 0, false, 'onboarding'], [false, 0, true, 'main'], [false, 1, true, 'none']] as const) {
    assert.equal(startupWindow({ configError, characters, onboardingDone }).open, open);
  }
});

test('she is left out only when the start-up check says she is damaged, not when it fails or hangs', async () => {
  const blocked = (run: () => Promise<{ last: string; status: number; stderr: string }>) => blockedStartupRole({ characterCatalog: '/library/current.json' }, 'si', run, () => {});
  assert.equal(await blocked(async () => ({ last: '{"character": null}', status: 0, stderr: '' })), 'si');
  assert.equal(await blocked(async () => ({ last: '', status: 1, stderr: 'boom' })), null);
  assert.equal(await blocked(() => Promise.reject(new DOMException('timeout', 'TimeoutError'))), null);
});

test('after a damaged start a good role is remembered before both children start again on it; a damaged one changes nothing', async () => {
  const supportDir = mkdtempSync(join(tmpdir(), 'role-'));
  try {
    saveLastCharacter(supportDir, 'si');
    const started: unknown[] = [];
    const choose = (id: string, found: string | null) => activateRole(id, { characterCatalog: '/library/current.json', supportDir },
      async () => ({ last: JSON.stringify({ character: found }), status: 0, stderr: '' }), () => started.push(lastCharacter(supportDir)));
    assert.deepEqual(await choose('birch', null), { ok: false, stage: 'prepare', reason: 'invalid_package' });
    assert.deepEqual([lastCharacter(supportDir), started], ['si', []]);
    assert.deepEqual(await choose('birch', 'birch'), { ok: true });
    assert.deepEqual(started, ['birch']);
    const dies = (stderr: string) => activateRole('si', { characterCatalog: '/library/current.json', supportDir }, async () => ({ last: '', status: 2, stderr }), () => started.push('si'));
    assert.deepEqual(await dies('unknown_character: si'), { ok: false, stage: 'prepare', reason: 'unknown_character', detail: 'unknown_character: si' });
    assert.deepEqual(await dies('Traceback'), { ok: false, stage: 'prepare', reason: 'internal_error', detail: 'Traceback' });
    rmSync(join(supportDir, 'state.json'));
    mkdirSync(join(supportDir, 'state.json', 'x'), { recursive: true });
    assert.deepEqual(await choose('si', 'si'), { ok: false, stage: 'prepare', reason: 'role_not_saved' });
    assert.deepEqual(started, ['birch']);
  } finally {
    rmSync(supportDir, { recursive: true, force: true });
  }
});
