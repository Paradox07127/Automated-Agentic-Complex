import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { DEFAULT_PLUGINS, shellPlan } from '../src/common/plugins.ts';
import type { FakeAnswer } from './fake-helper.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { BlacklistFile } from '../src/main/attention/blacklist.ts';
import { NO_ANSWER } from '../src/main/attention/sampler.ts';
import { shellRecorders, shellWatchers } from '../src/main/attention/watchers.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { settle } from './wait.ts';

const ok = (result: Record<string, unknown>): FakeAnswer => ({ ok: true, result });
const err = (code: string): FakeAnswer => ({ ok: false, error: { code, message: '' } });

const STATE_DIR = mkdtempSync(join(tmpdir(), 'ws-watch-'));
writeFileSync(join(STATE_DIR, 'blacklist.json'), JSON.stringify({ mode: 'deny' }));
after(() => rmSync(STATE_DIR, { recursive: true, force: true }));

test('shellWatchers and shellRecorders share one workspace.watch registration and fan out workspace.changed events', async () => {
  const requests: [string, Record<string, unknown>][] = [];
  const answers: Record<string, FakeAnswer> = {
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
      sendSurfaces: () => true, sendSurface: () => true, sendCovered: () => true, sendPassThrough: () => true, sendWindowPlay: () => false,
      setHitExclusions: () => true, cursorMoved: () => {},
    },
    cursor: () => ({ x: 0, y: 0 }),
    unitAt: () => 1,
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
    attention: () => ({ reading: true }),
  })!;
  try {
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
  } finally {
    watchers.stop();
    recorders.stop();
  }
});
