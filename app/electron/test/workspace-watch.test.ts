import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { DEFAULT_PLUGINS, shellPlan } from '../src/common/plugins.ts';
import type { HelperAnswer } from '../src/common/push-to-talk.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { BlacklistFile } from '../src/main/attention/blacklist.ts';
import { NO_ANSWER } from '../src/main/attention/sampler.ts';
import { shellRecorders, shellWatchers } from '../src/main/attention/watchers.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { settle } from './wait.ts';

const ok = (result: Record<string, unknown>): HelperAnswer => ({ ok: true, result });
const err = (code: string): HelperAnswer => ({ ok: false, error: { code } });

const STATE_DIR = mkdtempSync(join(tmpdir(), 'ws-watch-'));
writeFileSync(join(STATE_DIR, 'blacklist.json'), JSON.stringify({ mode: 'deny' }));
after(() => rmSync(STATE_DIR, { recursive: true, force: true }));

test('WorkspaceWatch registers workspace.watch once across concurrent and subsequent ensure() calls and retries after failure', async () => {
  let calls = 0;
  let resolveFirst!: (a: HelperAnswer) => void;
  const first = new WorkspaceWatch({
    request: async (op) => {
      assert.equal(op, 'workspace.watch');
      calls += 1;
      return new Promise<HelperAnswer>((r) => { resolveFirst = r; });
    },
  });
  const p1 = first.ensure();
  const p2 = first.ensure();
  assert.equal(calls, 1);
  resolveFirst(ok({ watching: true, front_pid: 702 }));
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, ok({ watching: true, front_pid: 702 }));
  assert.deepEqual(r2, r1);
  assert.deepEqual(await first.ensure(), r1);
  assert.equal(calls, 1);

  let fail = true;
  let retries = 0;
  const retrying = new WorkspaceWatch({
    request: async () => {
      retries += 1;
      return fail ? err('helper_exited') : ok({ watching: true });
    },
  });
  assert.deepEqual(await retrying.ensure(), err('helper_exited'));
  fail = false;
  assert.deepEqual(await retrying.ensure(), ok({ watching: true }));
  assert.deepEqual(await retrying.ensure(), ok({ watching: true }));
  assert.equal(retries, 2);
});

test('WorkspaceWatch fans out workspace.changed events to active subscribers and respects unsubscribe', () => {
  const ws = new WorkspaceWatch({ request: async () => ok({ watching: true }) });
  const a: Record<string, unknown>[] = [];
  const b: Record<string, unknown>[] = [];
  const offA = ws.subscribe((d) => a.push(d));
  const offB = ws.subscribe((d) => b.push(d));
  ws.event('ax.notification', { reason: 'ignored' });
  ws.event('workspace.changed', { reason: 'screens' });
  offA();
  ws.event('workspace.changed', { reason: 'front_app', front_pid: 900 });
  offB();
  assert.deepEqual(a, [{ reason: 'screens' }]);
  assert.deepEqual(b, [{ reason: 'screens' }, { reason: 'front_app', front_pid: 900 }]);
});

test('shellWatchers and shellRecorders share one workspace.watch registration and fan out workspace.changed events', async () => {
  const requests: [string, Record<string, unknown>][] = [];
  const answers: Record<string, HelperAnswer> = {
    'workspace.watch': ok({ watching: true, front_pid: 702 }),
    'screens.list': ok({ screens: [{ display_id: 1, frame: { x: 0, y: 0, width: 1440, height: 900 }, visible: { x: 0, y: 25, width: 1440, height: 875 }, scale: 2, primary: true }] }),
    'windows.list': ok({ windows: [] }),
    'ax.focused': ok({ focus: null }),
    'ax.dialog_buttons': ok({ buttons: [] }),
    'ax.overlays': ok({ banners: [], ime: [] }),
    'attention.sample': ok({ front: { pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit' } }),
    'ax.watch': ok({ watching: true }),
    'input.watch': ok({ watching: true }),
  };
  const helper = {
    request: async (op: string, params: Record<string, unknown> = {}) => {
      requests.push([op, params]);
      return answers[op] ?? err('unsupported');
    },
  };
  const workspace = new WorkspaceWatch(helper);
  const common = {
    argv: [],
    platform: 'mac' as const,
    helper,
    workspace,
    saved: () => ({}),
    ownPids: () => [77],
    plan: () => shellPlan({ ...DEFAULT_PLUGINS, screen_awareness: true }),
    log: () => {},
    clock: { now: () => 0, every: () => () => {} },
  };
  const watchers = shellWatchers({
    ...common,
    link: {
      hello: null, capabilities: [], hidden: false, lastCursorHit: false,
      on: () => () => {},
      sendSurfaces: () => true, sendSurface: () => true, sendCovered: () => true, sendPassThrough: () => true,
      setHitExclusions: () => true, cursorMoved: () => {}, sendAttentionSide: () => true,
    },
    cursor: () => ({ x: 0, y: 0 }),
    attention: () => ({ reflex: null, systemPaused: false, frontFullscreen: false, user: NO_ANSWER }),
    keyIdle: () => 60,
    avatarHidden: () => false,
    setHidden: () => {},
    linkLog: () => {},
  })!;
  const recorders = shellRecorders({
    ...common,
    axWatch: new AxWatchMux(helper), blacklist: new BlacklistFile(join(STATE_DIR, 'blacklist.json')),
    agentd: { request: async () => ({ status: 202, body: Buffer.alloc(0) }) },
    attention: () => ({ user: NO_ANSWER }),
  })!;
  watchers.helper(true);
  recorders.helper(true);
  recorders.agentd(true);
  await settle(20);
  assert.equal(requests.filter(([op]) => op === 'workspace.watch').length, 1);

  requests.length = 0;
  answers['attention.sample'] = ok({ front: { pid: 800, name: 'Notes', app_id: 'com.apple.Notes' } });
  workspace.event('workspace.changed', { reason: 'front_app', front_pid: 800 });
  workspace.event('workspace.changed', { reason: 'screens' });
  await settle(20);
  assert.equal(requests.filter(([op]) => op === 'screens.list').length, 1, 'GiveWay re-reads screens');
  assert.equal(requests.filter(([op, p]) => op === 'ax.watch' && p.pid === 800).length, 1, 'ActivityRecorder attaches new front app');
  watchers.stop();
  recorders.stop();
});
