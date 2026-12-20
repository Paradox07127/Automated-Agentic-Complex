import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diagTts, reduced, RuntimeCoordinator, runtimeJson } from '../src/common/runtime.ts';

const t0 = 1_000_000, t1 = 2_000_000;

test('a child change sets since and ends the agentd run, its voice state too', () => {
  let s = new RuntimeCoordinator(() => t0).snapshot;
  s = reduced(s, { kind: 'child', name: 'agentd', state: { kind: 'running' }, pid: 7 }, t1);
  assert.deepEqual(s.processes.agentd, { state: { kind: 'running' }, pid: 7, stage: null, since: t1 });
  s = reduced(s, { kind: 'agentdHealth', stage: 'ready', degraded: ['observations'] }, t1);
  s = reduced(s, { kind: 'agentdReady' }, t1);
  s = reduced(s, { kind: 'tts', view: { provider: 'none', phase: 'off', reason: 'not_configured', retryAfterS: null } }, t1);
  assert.equal(s.agentdReady, true);
  assert.equal(s.processes.agentd.stage, 'ready');

  const later = 3_000_000;
  assert.deepEqual(reduced(s, { kind: 'child', name: 'agentd', state: { kind: 'running' }, pid: 7 }, later), s);
  const next = reduced(s, { kind: 'child', name: 'agentd', state: { kind: 'backoff', seconds: 2 }, pid: null }, later);
  assert.deepEqual(next.processes.agentd, { state: { kind: 'backoff', seconds: 2 }, pid: null, stage: null, since: later });
  assert.equal(next.agentdReady, false);
  assert.deepEqual(next.degraded, []);
  assert.deepEqual(next.tts, new RuntimeCoordinator(() => t0).snapshot.tts);
  assert.deepEqual(reduced(s, { kind: 'child', name: 'agentd', state: { kind: 'stopped' }, pid: null }, later).tts, new RuntimeCoordinator(() => t0).snapshot.tts);
  // The same state with another pid only takes the pid.
  const pid = reduced(s, { kind: 'child', name: 'agentd', state: { kind: 'running' }, pid: 8 }, later);
  assert.deepEqual(pid.processes.agentd, { state: { kind: 'running' }, pid: 8, stage: 'ready', since: t1 });
  assert.equal(pid.agentdReady, true);
  assert.equal(pid.tts.phase, 'off');
  assert.equal(pid.revision, s.revision + 1);
});

test('a run without a voice (NoVoice never changes) reads its state from /diag/state, not unknown', () => {
  // connections.tts as agentd's _diag_connections builds it for NoVoice.
  const body = { connections: { tts: { configured: false, result: null, at: null, provider: 'none', state: 'off', reason: 'not_configured',
    retry_after_s: null, token_set: false }, updated_at: '2026-11-24T00:00:00Z' } };
  const view = diagTts(body);
  assert.deepEqual(view, { provider: 'none', phase: 'off', reason: 'not_configured', retryAfterS: null });
  const ready = reduced(reduced(new RuntimeCoordinator(() => t0).snapshot, { kind: 'child', name: 'agentd', state: { kind: 'running' }, pid: 7 }, t1),
    { kind: 'tts', view: view! }, t1);
  assert.equal(runtimeJson(ready).tts.state, 'off');
  assert.equal(diagTts({ connections: {} }), null);
  assert.equal(diagTts(null), null);
});

test('nested sends are queued and delivered in order', () => {
  const c = new RuntimeCoordinator(() => t0);
  const first: string[] = [], second: string[] = [];
  c.observe((s) => {
    first.push(s.processes.agentd.state.kind);
    if (s.processes.agentd.state.kind === 'starting') c.send({ kind: 'child', name: 'agentd', state: { kind: 'running' }, pid: 1 });
  });
  c.observe((s) => second.push(s.processes.agentd.state.kind));
  c.send({ kind: 'child', name: 'agentd', state: { kind: 'starting' }, pid: null });
  // Every observer sees "starting" before anyone sees "running".
  assert.deepEqual(first, ['stopped', 'starting', 'running']);
  assert.deepEqual(second, ['stopped', 'starting', 'running']);
  assert.equal(c.snapshot.revision, 2);
});
