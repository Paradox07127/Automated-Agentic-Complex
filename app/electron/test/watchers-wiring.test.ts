// The activity and timeline recorders wired as index.ts wires them (src/main/attention/watchers.ts), on a fake helper and a fake agentd.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_PLUGINS, shellPlan } from '../src/common/plugins.ts';
import type { FakeAnswer } from './fake-helper.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { BlacklistFile } from '../src/main/attention/blacklist.ts';
import { shellRecorders } from '../src/main/attention/watchers.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { settle } from './wait.ts';

test('no recorder watches without screen awareness, before agentd first answers or while it says paused; its answer that intake is on starts both', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'recorders-'));
  writeFileSync(join(dir, 'blacklist.json'), JSON.stringify({ mode: 'deny' }));
  const requests: [string, Record<string, unknown>][] = [], timers = new Set<() => void>();
  const helper = { request: async (op: string, params: Record<string, unknown> = {}): Promise<FakeAnswer> => {
    requests.push([op, params]);
    return { ok: true, result: op === 'attention.sample' ? { front: { pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit' } } : { watching: true } };
  } };
  let reading = false, screen_awareness = false;
  const recorders = shellRecorders({
    argv: [], helper, workspace: new WorkspaceWatch(helper), axWatch: new AxWatchMux(helper), blacklist: new BlacklistFile(join(dir, 'blacklist.json')),
    agentd: { request: async () => ({ status: 202, body: Buffer.alloc(0) }) }, saved: () => ({ share_actions: true }), ownPids: () => [77],
    plan: () => shellPlan({ ...DEFAULT_PLUGINS, screen_awareness }), attention: () => ({ reading }), log: () => {},
    clock: { every: (_ms, fn) => { timers.add(fn); return () => { timers.delete(fn); }; } },
  })!;
  /** The app watched and whether actions are, after a tick. */
  const watched = async () => {
    for (const fn of [...timers]) fn();
    await settle(20);
    const last = (op: string) => requests.filter(([name]) => name === op).at(-1)?.[1];
    return [last('ax.watch')?.pid ?? null, last('input.actions')?.enabled ?? false];
  };
  try {
    recorders.helper(true);
    reading = true;
    recorders.agentd(true);
    assert.deepEqual(await watched(), [null, false], 'screen awareness off');
    reading = false;
    screen_awareness = true;
    recorders.agentd(true);
    assert.deepEqual(await watched(), [null, false], 'no answer yet');
    for (reading of [true, false, true]) assert.deepEqual(await watched(), [reading ? 702 : null, reading], `reading ${reading}`);
  } finally {
    recorders.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
