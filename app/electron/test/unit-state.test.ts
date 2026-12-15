// A fake renderer's `unit_state` lines reach the link's onUnitState unchanged but `v` and `type`, in one order with the
// receipts, from an avatar that lists `dispatch_unit` and `behavior_receipt`; from any other they go nowhere.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { decodeLine } from '../src/common/c3.ts';
import { agentdForwarding } from '../src/main/agentd/forward.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { sleep, until } from './wait.ts';

const EXAMPLE = resolve(import.meta.dirname, '../../../protocol/C3-host-ipc/examples/pending/avatar-to-companion-unit-state.ndjson');
const lines = readFileSync(EXAMPLE, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => decodeLine(l)!);
const strip = ({ v: _v, type: _type, ...body }: Record<string, unknown>) => body;

/** A link whose receipts and unit states go to `got` as [kind, body]; `capabilities` are her hello's. */
async function linked(capabilities: string[], run: (a: FakeAvatar, got: [string, unknown][], log: string[]) => Promise<void>) {
  const got: [string, unknown][] = [], log: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'c3-us-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: (l) => log.push(l),
    onBehaviorReceipt: (b) => got.push(['receipt', b]), onUnitState: (b) => got.push(['unit_state', b]) });
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link);
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities });
    assert.ok(await until(2, () => link.hello?.pid === 99));
    await run(a, got, log);
  } finally {
    a.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the example session\'s unit_state lines reach onUnitState unchanged and in order with its receipts', async () => {
  const [hello, ...sent] = lines;
  assert.equal(hello!.type, 'hello');
  assert.ok(sent.some((m) => m.type === 'unit_state'));
  await linked(hello!.capabilities as string[], async (a, got, log) => {
    for (const m of sent) a.send(m);
    assert.ok(await until(2, () => got.length >= sent.length), log.join(' | '));
    await sleep(100);
    assert.deepEqual(got, sent.map((m) => [m.type === 'unit_state' ? 'unit_state' : 'receipt', strip(m)]));
  });
});

test('without dispatch_unit or behavior_receipt in her hello a unit_state goes nowhere and is logged', async () => {
  const state = lines.find((m) => m.type === 'unit_state')!;
  for (const capabilities of [['behavior_receipt'], ['dispatch_unit']]) {
    await linked(capabilities, async (a, got, log) => {
      a.send(state);
      assert.ok(await until(2, () => log.some((l) => l.includes('rejected type=unit_state why=capability'))), log.join(' | '));
      assert.deepEqual(got, []);
    });
  }
});

test('agentd gets each unit_state at POST /behavior/unit_states, after the receipts sent before it', async () => {
  const posted: [string, unknown][] = [], log: string[] = [];
  const forwarding = agentdForwarding({ epoch: 1, log: (l) => log.push(l), post: async (path, body) => {
    posted.push([path, body]);
    return { status: 200, body: null };
  } });
  const state = strip(lines.find((m) => m.type === 'unit_state')!);
  try {
    forwarding.onBehaviorReceipt({ behavior_id: 'b1', phase: 'running' });
    forwarding.onUnitState(state);
    assert.ok(await until(2, () => posted.length === 2), log.join(' | '));
    assert.deepEqual(posted, [['/behavior/receipts', { behavior_id: 'b1', phase: 'running' }], ['/behavior/unit_states', state]]);
  } finally {
    forwarding.stop();
  }
});
