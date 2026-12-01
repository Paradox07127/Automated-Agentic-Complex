// Which window the app opens at launch, and which role it starts without.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startupWindow } from '../src/common/startup.ts';
import type { ToolResult } from '../src/main/ops/context.ts';
import { blockedStartupRole } from '../src/main/role-recovery.ts';

test('a config error opens 主页; a first run the guide; no character 角色; otherwise nothing', () => {
  assert.deepEqual(startupWindow({ configError: true, characters: 0, onboardingDone: false }), { open: 'main', route: '/home' });
  assert.deepEqual(startupWindow({ configError: true, characters: 2, onboardingDone: true }), { open: 'main', route: '/home' });
  // The guide comes first; the character page waits until it is done.
  assert.deepEqual(startupWindow({ configError: false, characters: 0, onboardingDone: false }), { open: 'onboarding' });
  assert.deepEqual(startupWindow({ configError: false, characters: 1, onboardingDone: false }), { open: 'onboarding' });
  assert.deepEqual(startupWindow({ configError: false, characters: 0, onboardingDone: true }), { open: 'main', route: '/character' });
  assert.deepEqual(startupWindow({ configError: false, characters: 1, onboardingDone: true }), { open: 'none' });
});

test('a damaged verdict starts without the role; a startup check that does not finish starts it, with one log line', async () => {
  const agentdDir = mkdtempSync(join(tmpdir(), 'startup-'));
  try {
    writeFileSync(join(agentdDir, 'character_tool.py'), '');
    const config = { characterCatalog: '/library/current.json', agentdDir };
    const reply = (last: string, status = 0): ToolResult => ({ last, status, stderr: status === 0 ? '' : 'Traceback: boom' });
    const blocked = async (run: () => Promise<ToolResult>, damaged?: string[], selected = 'si') => {
      const lines: string[] = [];
      const role = await blockedStartupRole({ ...config, damagedCharacters: damaged }, selected, run, (line) => lines.push(line));
      return { role, lines: lines.length };
    };
    assert.deepEqual(await blocked(async () => reply('{"character": null}')), { role: 'si', lines: 0 });
    assert.deepEqual(await blocked(async () => reply('{"character": "si"}')), { role: null, lines: 0 });
    assert.deepEqual(await blocked(async () => reply('{"character": "si"}'), ['si']), { role: 'si', lines: 0 });
    for (const run of [async () => reply('', 1), async () => reply('not json'), async () => reply('{"character": "cedar"}'),
      () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))]) {
      assert.deepEqual(await blocked(run), { role: null, lines: 1 });
    }
    // The catalog's own damage verdict still holds when the check does not finish.
    assert.deepEqual(await blocked(async () => reply('', 1), ['si']), { role: 'si', lines: 1 });
    assert.deepEqual(await blocked(async () => assert.fail('no check for no role'), undefined, ''), { role: null, lines: 0 });
  } finally {
    rmSync(agentdDir, { recursive: true, force: true });
  }
});
