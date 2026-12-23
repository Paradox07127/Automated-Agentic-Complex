import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { FakeAnswer } from './fake-helper.ts';
import { askForPluginGrants } from '../src/main/ops/permissions.ts';
import { opsContext } from './ops-context.ts';

test('turning a capture plug-in on asks the system for the missing grants it needs, and only on macOS', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-grants-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const asked = async (accessibility: string, plugin: string, platform: 'mac' | 'windows' = 'mac') => {
    const kinds: unknown[] = [];
    await askForPluginGrants(opsContext(dir, { platform, helper: { request: async (op: string, params?: Record<string, unknown>): Promise<FakeAnswer> => {
      if (op === 'permissions.request') kinds.push(params!.kind);
      return { ok: true, result: op === 'permissions.status' ? { accessibility, screenRecording: 'denied', microphone: 'notDetermined' } : { state: 'denied' } };
    } } }), [plugin]);
    return kinds;
  };
  assert.deepEqual(await asked('denied', 'screen_reading'), ['accessibility']);
  assert.deepEqual(await asked('granted', 'screen_reading'), []);
  assert.deepEqual(await asked('denied', 'voice'), []);
  assert.deepEqual(await asked('denied', 'screen_reading', 'windows'), []);
});
