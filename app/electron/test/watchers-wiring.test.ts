// The timeline recorder wired as index.ts wires them (src/main/attention/watchers.ts), on a fake helper and a fake agentd.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { DEFAULT_PLUGINS, shellPlan } from '../src/common/plugins.ts';
import { attentionSample, type FakeAnswer, ok } from './fake-helper.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { BlacklistFile } from '../src/main/attention/blacklist.ts';
import { HelperConnection } from '../src/main/helper/client.ts';
import { MouseDowns } from '../src/main/attention/mouse-downs.ts';
import { shellRecorders, shellWatchers, windowsOnlyOf } from '../src/main/attention/watchers.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import type { LinkEvent } from '../src/main/renderer/link.ts';
import { settle, sleep, until } from './wait.ts';

test('nothing is watched without screen awareness, before agentd first answers or while it says paused; its answer that intake is on starts the recorder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'recorders-'));
  writeFileSync(join(dir, 'blacklist.json'), JSON.stringify({}));
  const requests: [string, Record<string, unknown>][] = [], timers = new Set<() => void>();
  const helper = { request: async (op: string, params: Record<string, unknown> = {}): Promise<FakeAnswer> => {
    requests.push([op, params]);
    return { ok: true, result: op === 'attention.sample' ? { front: { pid: 702, name: 'TextEdit', app_id: 'com.apple.TextEdit' } } : { watching: true } };
  } };
  let screen_awareness = false, share_typed_text = false;
  const recorders = shellRecorders({
    helper, workspace: new WorkspaceWatch(helper), axWatch: new AxWatchMux(helper), blacklist: new BlacklistFile(join(dir, 'blacklist.json')),
    agentd: { request: async () => ({ status: 202, body: Buffer.alloc(0) }) }, saved: () => ({ share_screen_text: true, share_typed_text }), ownPids: () => [77],
    plan: () => shellPlan({ ...DEFAULT_PLUGINS, screen_awareness }), log: () => {},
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
    recorders.intake(true);
    recorders.agentd(true);
    assert.deepEqual(await watched(), [null, false], 'screen awareness off');
    recorders.intake(false);
    screen_awareness = true;
    recorders.agentd(true);
    assert.deepEqual(await watched(), [null, false], 'no answer yet');
    for (const reading of [true, false, true]) {
      recorders.intake(reading);
      if (reading) recorders.sampled(attentionSample());
      assert.deepEqual(await watched(), [reading ? 702 : null, reading], `reading ${reading}`);
    }
    screen_awareness = false;
    share_typed_text = true;
    recorders.settingsChanged();
    recorders.agentd(true);
    assert.deepEqual(await watched(), [null, false]);
    assert.equal(requests.some(([op, params]) => op === 'ax.watch' && params.read_value), false, 'the same save disabled Screen Awareness');
  } finally {
    recorders.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the front window is read for the timeline only with screen text on; what is typed alone brings no record of a window', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'recorders-'));
  writeFileSync(join(dir, 'blacklist.json'), JSON.stringify({}));
  try {
    for (const [on, reads, kinds] of [[false, 0, []], [true, 2, ['window', 'click']]] as const) {
      const timers = new Set<() => void>(), posted: { kind: string }[] = [];
      let trees = 0;
      mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const helper = { request: async (op: string): Promise<FakeAnswer> => {
        if (op === 'ax.window_tree') trees += 1;
        return op === 'ax.window_tree' ? ok({ matched: true, text: 'window', truncated: false, secure: false })
          : ok({ watching: true, front: null });
      } };
      const recorders = shellRecorders({
        helper, workspace: new WorkspaceWatch(helper), axWatch: new AxWatchMux(helper), blacklist: new BlacklistFile(join(dir, 'blacklist.json')),
        agentd: { request: async (_method, path, body) => {
          if (path === '/context/timeline') posted.push(...(body as { records: { kind: string }[] }).records);
          return { status: 202, body: Buffer.alloc(0) };
        } },
        saved: () => ({ share_screen_text: on, share_typed_text: true }), ownPids: () => [77],
        plan: () => shellPlan({ ...DEFAULT_PLUGINS, screen_awareness: true }), log: () => {},
        clock: { every: (_ms, fn) => { timers.add(fn); return () => { timers.delete(fn); }; } },
      });
      const beat = async () => {
        await settle(20);
        recorders.sampled(attentionSample({ ts: Date.now() / 1000 + 1 }));
        await settle(20);
        for (const fn of [...timers]) fn();
        await settle(20);
      };
      recorders.intake(true);
      recorders.agentd(true);
      await beat();
      await beat();
      recorders.event('input.action', { kind: 'click', pid: 702, target: null });
      await beat();
      await beat();
      mock.timers.tick(5000);
      await beat();
      recorders.stop();
      mock.timers.reset();
      assert.deepEqual([trees, posted.map((r) => r.kind)], [reads, kinds], String(on));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('replayed presses do not click twice and another button cannot end a drag', () => {
  const mouse = new MouseDowns({ helper: { request: async () => ok({ watching: true }) },
    fromHelper: ({ x, y }) => ({ x, y: 900 - y }), inputTime: () => 0, log() {} });
  mouse.helper(true);
  const wire = new HelperConnection({ write() {}, onBroken: assert.fail, onEvent: e => mouse.event(e.event, e.data) });
  const hit: number[] = [];
  mouse.on(p => hit.push(p.x));
  const feed = (seq: number, button: number, x?: number) => {
    const data = x === undefined ? { kind: 'mouse_up', button } : { kind: 'mouse_down', button, x, y: 25, at: 1 };
    wire.feed(Buffer.from(JSON.stringify({ v: 1, event: 'input.activity', seq, data }) + '\n'));
  };
  feed(1, 0, -50);
  feed(1, 0, -50);
  feed(2, 1, 10);
  feed(3, 1);
  assert.deepEqual(mouse.press, { x: -50, y: 875 });
  feed(4, 0);
  feed(2, 1, 10);
  assert.equal(mouse.press, null);
  assert.deepEqual(hit, [-50, 10]);
});

test('a run given one process of its own meets that process\'s windows and asks the helper nothing else of the user\'s', async () => {
  const requests: [string, Record<string, unknown>][] = [], listeners = new Set<(e: LinkEvent) => void>();
  const helper = { request: async (op: string, params: Record<string, unknown> = {}): Promise<FakeAnswer> => {
    requests.push([op, params]);
    return ok({ watching: true, front_pid: 702, screens: [{ display_id: 1, frame: { x: 0, y: 0, width: 1440, height: 900 },
      visible: { x: 0, y: 25, width: 1440, height: 875 }, scale: 2, primary: true }], windows: [] });
  } };
  const sent = () => true;
  const watchers = shellWatchers({
    helper: windowsOnlyOf(helper, 42), workspace: new WorkspaceWatch(helper), saved: () => null,
    link: { hidden: false, hello: { v: 1, type: 'hello', role: 'avatar', pid: 4100, capabilities: [] } as never, on: (l) => { listeners.add(l); return () => listeners.delete(l); },
      sendSurfaces: sent, sendSurface: sent, sendCovered: sent, sendPassThrough: sent, sendWindowPlay: sent, sendWindowHit: sent },
    cursor: () => ({ x: 350, y: 500 }), inputTime: () => 0, mainHeight: () => 900, unitAt: () => 1, ownPids: () => [77], attention: () => null,
    windowScene: async () => ({ status: 0, body: null }), collaborating: () => false, setHidden() {}, log() {}, linkLog() {},
  });
  try {
    watchers.helper(true);
    for (const e of [{ kind: 'hello', hello: { pid: 4100 } }, { kind: 'message', message: { type: 'window_frame', display_id: 1, frame: { x: 0, y: 0, w: 1440, h: 900 } } },
      { kind: 'message', message: { type: 'hit_capsules', space: 'global', capsules: [{ a: [350, 500], b: [350, 680], r: 50 }] } }]) for (const l of listeners) l(e as never);
    await until(2, () => requests.some(([op]) => op === 'windows.list'));
    await sleep(100);
    assert.deepEqual([...new Set(requests.map((r) => JSON.stringify(r)))].sort(),
      ['["screens.list",{}]', '["windows.list",{"pid":42}]', '["workspace.watch",{"enabled":true}]']);
  } finally {
    watchers.stop();
  }
});
