// 语音 at a first launch (agentd.ts firstVoiceLaunch, settings.ts firstVoice): on, with her voice muted where agentd says it
// would be slow; never once config.json holds the switch, whoever set it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstVoiceLaunch } from '../src/common/agentd.ts';
import type { AgentdApi } from '../src/common/c6.ts';
import type { SettingValue } from '../src/common/settings.ts';

function launch(saved: Record<string, unknown>, reply: { status: number; body: Record<string, unknown> | null }) {
  const written: Record<string, SettingValue>[] = [];
  const asked: string[] = [];
  const agentd = { json: async (_method: string, path: string) => {
    asked.push(path);
    return path === '/settings/changed' ? { status: 200, body: {} } : reply;
  } } as unknown as AgentdApi;
  return { written, asked, run: () => firstVoiceLaunch({ agentd, read: () => saved, save: (values) => written.push(values) }) };
}

test('a switch config.json holds stays as it is, also one the user turned on on a slow machine', async () => {
  for (const on of [true, false]) {
    const set = launch({ plugins: { voice: on } }, { status: 200, body: { voice_slow: true } });
    assert.equal(await set.run(), null);
    assert.deepEqual(set.written, []);
  }
});

test('an unset switch is saved on, with her voice muted and agentd told where it would be slow; nothing while agentd cannot tell', async () => {
  for (const slow of [true, false]) {
    const first = launch({}, { status: 200, body: { voice_slow: slow } });
    assert.equal(await first.run(), !slow);
    assert.deepEqual(first.written, [{ ...(slow && { mute: true }), 'plugins.voice': true }]);
    assert.deepEqual(first.asked, ['/capabilities?voice_speed=1', ...(slow ? ['/settings/changed'] : [])]);
  }
  for (const reply of [{ status: 200, body: { voice_slow: null } }, { status: 503, body: null }]) {
    const unknown = launch({}, reply);
    assert.equal(await unknown.run(), null);
    assert.deepEqual(unknown.written, []);
  }
});
