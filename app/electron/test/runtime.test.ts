// The runtime snapshot the pages follow (src/common/runtime.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RuntimeState, ttsView } from '../src/common/runtime.ts';

test('a page gets the snapshot at once and then only changes; a new agentd run forgets the last one\'s voice', () => {
  const runtime = new RuntimeState(), seen: ReturnType<RuntimeState['snapshot']>[] = [];
  const processes = (kind: 'running' | 'starting') => ({ agentd: { state: { kind }, pid: 1 }, avatar: { state: { kind: 'stopped' as const }, pid: null } });
  runtime.set({ gender: 'female', processes: processes('running') });
  runtime.events.subscribe((e) => seen.push(JSON.parse(e.data)));
  assert.equal(seen.at(-1)?.character.gender, 'female');
  runtime.set({ tts: ttsView({ state: 'ready', muted: true })! });
  runtime.set({ processes: processes('running') });
  assert.deepEqual(seen.map((s) => s.tts.state), ['unknown', 'ready']);
  runtime.set({ processes: processes('starting') });
  assert.deepEqual(seen.map((s) => s.tts.state), ['unknown', 'ready', 'unknown']);
  assert.deepEqual(seen.map((s) => s.tts.muted), [false, true, false]);
});

test('her speech reaches a page as it starts and ends, and a resize drag pushes once per percent', () => {
  const runtime = new RuntimeState(), seen: ReturnType<RuntimeState['snapshot']>['avatar'][] = [];
  const avatar = { character: 'aster', appearance: 'default', scale: 1, speaking: false, gpuLoad: null };
  runtime.set({ avatar });
  runtime.events.subscribe((e) => seen.push(JSON.parse(e.data).avatar));
  runtime.set({ avatar: { ...avatar, speaking: true } });
  runtime.set({ avatar });
  for (const scale of [1.001, 1.002, 1.01]) runtime.set({ avatar: { ...avatar, scale } });
  assert.deepEqual(seen.map((a) => [a.speaking, a.scale]), [[false, 1], [true, 1], [false, 1], [false, 1.01]]);
});
