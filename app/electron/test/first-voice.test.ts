// 语音 at a first launch (agentd.ts firstVoiceLaunch, settings.ts firstVoice): off where agentd says her voice would be slow,
// on where it would not; never once config.json holds the switch, whoever set it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstVoiceLaunch } from '../src/common/agentd.ts';
import type { AgentdApi } from '../src/common/c6.ts';
import { firstVoice, type SettingValue } from '../src/common/settings.ts';

function launch(saved: Record<string, unknown>, reply: { status: number; body: Record<string, unknown> | null }) {
  const asked: string[] = [], written: Record<string, SettingValue>[] = [];
  const agentd = {
    json: async (method: string, path: string) => {
      asked.push(`${method} ${path}`);
      return reply;
    },
  } as unknown as AgentdApi;
  return { asked, written, run: () => firstVoiceLaunch({ agentd, read: () => saved, save: (values) => written.push(values) }) };
}

test('a switch config.json holds stays as it is, also one the user turned on on a slow machine', async () => {
  for (const on of [true, false]) {
    const set = launch({ plugins: { voice: on } }, { status: 200, body: { voice_slow: true } });
    assert.equal(await set.run(), null);
    assert.deepEqual([set.asked, set.written], [[], []]);
  }
  assert.deepEqual(firstVoice({ plugins: { voice: true } }, true), {});
});

test('an unset switch is saved off where agentd says her voice would be slow and on where not; nothing while it cannot tell', async () => {
  for (const slow of [true, false]) {
    const first = launch({}, { status: 200, body: { voice_slow: slow } });
    assert.equal(await first.run(), !slow);
    assert.deepEqual([first.asked, first.written], [['GET /capabilities?voice_speed=1'], [{ 'plugins.voice': !slow }]]);
  }
  for (const reply of [{ status: 200, body: { voice_slow: null } }, { status: 200, body: {} }, { status: 503, body: null }]) {
    const unknown = launch({}, reply);
    assert.equal(await unknown.run(), null);
    assert.deepEqual(unknown.written, []);
  }
});
