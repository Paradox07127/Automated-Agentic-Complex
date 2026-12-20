// Clicks on her and the desktop actions that act on her (src/main/interaction/shell.ts), as index.ts wires them: left
// clicks, claimRitual, gift, free roam and click-through all. A fake agentd, a fake link, a fake clock and a temporary config.json.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { BridgeFailure } from '../src/common/bridge.ts';
import type { ActionRow, Actions } from '../src/common/c3.ts';
import { silentSource } from '../src/common/feed.ts';
import { PageSession } from '../src/common/page.ts';
import { interactionShell } from '../src/main/interaction/shell.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { settingsOps } from '../src/main/ops/settings.ts';
import { settle } from './wait.ts';
import { ProcessHistory } from '../src/main/ops/supervisor.ts';

const row = (id: string, o: Partial<ActionRow> = {}): ActionRow => ({ id, name: id, section: 'interact', duration: null, trigger: '',
  required_reason: null, missing: null, ...o });

function harness(o: { status?: number; body?: unknown; offline?: boolean; settings?: Record<string, unknown>; quickInputOpen?: boolean;
  actions?: ActionRow[]; noLink?: boolean; noDesktop?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'interaction-'));
  const configPath = join(dir, 'config.json');
  const calls: string[] = [], lines: string[] = [], requests: { method: string; path: string; json: unknown }[] = [];
  let now = 1000, actionQueries = 0;
  const timers: { at: number; fn: () => void }[] = [];
  const link = { clickThroughAll: false, currentCharacter: 'aster' as string | null,
    actions: async (character: string): Promise<Actions> => { actionQueries += 1; return { v: 1, type: 'actions', character, actions: o.actions ?? [], switches: {} }; },
    playAction: async (character: string, id: string, speed: number, loop: boolean) => { calls.push(`play ${character} ${id} ${speed} ${loop}`); } };
  const desktop = { quickInputOpen: o.quickInputOpen ?? false, openQuickInput: () => calls.push('quickInput'),
    notice: (text: string) => calls.push(`notice ${text}`), pushState: () => calls.push('pushState') };
  const request = async (method: string, path: string, json: unknown) => {
    requests.push({ method, path, json });
    if (o.offline) throw new Error('ECONNREFUSED');
    return { status: o.status ?? 202, body: JSON.stringify(o.body ?? {}) };
  };
  // The main window's settings ops over this config.json, as index.ts gives free roam.
  const ctx: OpsContext = {
    platform: 'mac', feedSource: null, components: () => [], processHistory: new ProcessHistory(),
    surface: 'main', routes, config: { path: configPath, supportDir: dir, devResources: null },
    agentd: { request: async (method: string, path: string, json: unknown) => {
      const r = await request(method, path, json);
      return { status: r.status, body: Buffer.from(r.body) };
    } } as unknown as OpsContext['agentd'],
    store: null, diag: null, supervisor: null, library: null, confirm: async () => true,
    shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} },
    clipboard: { writeText: () => {} },
    dialog: { pickFile: async () => null, pickFolder: async () => null, saveFile: async () => false },
    app: { version: '0', os: 'test' }, loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource,
    saved: { fps: () => {}, hotkey: () => {}, renderLive: (keys) => calls.push(`renderLive ${keys.join(',')}`) },
    log: (line) => lines.push(line),
  };
  const save = settingsOps(ctx)['settings.save']!;
  const shell = interactionShell({
    request,
    settings: () => { try { return JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>; } catch { return o.settings ?? {}; } },
    saveSettings: async (changes) => (await save([changes], new PageSession(() => {}))) as { error?: string },
    link: o.noLink ? null : link,
    desktop: () => (o.noDesktop ? null : desktop),
    openSessions: () => calls.push('sessions'),
    onContextMenu: (at, held) => calls.push(`menu ${at.x},${at.y}${held ? ' held' : ''}`),
    onRingPointer: (phase, at) => calls.push(`ring ${phase} ${at.x},${at.y}`),
    clickThroughChanged: () => calls.push('clickThroughChanged'),
    log: (line) => lines.push(line),
    clock: { now: () => now, after: (s, fn) => { timers.push({ at: now + s, fn }); } },
  });
  /** Moves the clock to `t` seconds after the start and runs the timers due by then. */
  const advance = async (t: number) => {
    now = 1000 + t;
    for (const timer of timers.splice(0).filter((x) => { if (x.at <= now) return true; timers.push(x); return false; })) timer.fn();
    await settle(20);
  };
  return {
    shell, calls, lines, requests, link, configPath, advance,
    actionQueries: () => actionQueries,
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('avatar_click quick_input opens 快速输入 as a run of clicks ends, unless it is open; read at the click', async () => {
  const h = harness({ settings: { avatar_click: 'quick_input' } });
  h.shell.click({ kind: 'left', at: { x: 0, y: 0 }, region: null });
  await h.advance(0.5);
  h.shell.click({ kind: 'left', at: { x: 0, y: 0 }, region: null });
  await h.advance(1.29);
  assert.deepEqual(h.calls, []);
  await h.advance(2);
  assert.deepEqual(h.calls, ['quickInput']);
  h.done();
  const open = harness({ settings: { avatar_click: 'quick_input' }, quickInputOpen: true });
  open.shell.click({ kind: 'left', at: { x: 0, y: 0 }, region: null });
  await open.advance(2);
  assert.deepEqual(open.calls, []);
  open.done();
  // Without the desktop panels the tap still goes out.
  const bare = harness({ settings: { avatar_click: 'quick_input' }, noDesktop: true, status: 409, body: { while: 'working' } });
  bare.shell.click({ kind: 'left', at: { x: 0, y: 0 }, region: null });
  await bare.advance(2);
  assert.equal(bare.requests.length, 1);
  bare.done();
});

test('a double click opens the sessions page and takes back its first half; the right button opens the character menu', async () => {
  const h = harness({ settings: { avatar_click: 'quick_input' }, status: 204 });
  h.shell.click({ kind: 'left', at: { x: 5, y: 6 }, region: null });
  h.shell.click({ kind: 'double' });
  await h.advance(2);
  assert.equal(h.requests.length, 0);
  h.shell.click({ kind: 'right', at: { x: 300, y: 400 } });
  assert.deepEqual(h.calls, ['sessions', 'menu 300,400']);
  // Each right click is one wheel record for the daily brief.
  await settle(20);
  assert.deepEqual(h.requests, [{ method: 'POST', path: '/interaction/record', json: { kind: 'wheel' } }]);
  assert.deepEqual(h.lines, []);
  h.done();
});

test('A right press on her opens the wheel held there and is one wheel record; its moves and release go to the wheel', async () => {
  const h = harness({ status: 204 });
  h.shell.rightDrag({ phase: 'down', at: { x: 300, y: 400 } });
  h.shell.rightDrag({ phase: 'move', at: { x: 320, y: 430 } });
  h.shell.rightDrag({ phase: 'up', at: { x: 330, y: 450 } });
  assert.deepEqual(h.calls, ['menu 300,400 held', 'ring move 320,430', 'ring up 330,450']);
  await settle(20);
  assert.deepEqual(h.requests, [{ method: 'POST', path: '/interaction/record', json: { kind: 'wheel' } }]);
  h.done();
});

test('the gift plays her gift action at speed 1, then tells agentd; a missing one, no link or a switch fails it', async () => {
  const h = harness({ actions: [row('wave'), row('interact_receive_gift')], status: 500 });
  await h.shell.actions.gift();
  await settle(20);
  assert.deepEqual(h.calls, ['play aster interact_receive_gift 1 false']);
  assert.equal(h.actionQueries(), 1);
  assert.deepEqual(h.requests.map((r) => [r.method, r.path, r.json]), [['POST', '/interaction/gift', { action_id: 'interact_receive_gift' }]]);
  assert.deepEqual(h.lines, ['GIFT action_id=interact_receive_gift status=500']);
  h.done();
  const missing = harness({ actions: [row('receive_gift', { missing: '缺少收礼动作的资源' })] });
  await assert.rejects(missing.shell.actions.gift(), { message: '缺少收礼动作的资源' });
  missing.done();
  const none = harness({ actions: [row('wave')] });
  await assert.rejects(none.shell.actions.gift(), { message: '当前角色尚未导入原作赠礼动作' });
  none.done();
  const move = harness({ actions: [row('receive_gift', { section: 'move' })] });
  await assert.rejects(move.shell.actions.gift(), { message: '该动作不支持单独播放' });
  move.done();
  const unlinked = harness({ noLink: true });
  await assert.rejects(unlinked.shell.actions.gift(), { message: '角色渲染进程未连接（配置异常）' });
  unlinked.done();
  const gone = harness({ actions: [row('receive_gift')] });
  gone.link.currentCharacter = null;
  await assert.rejects(gone.shell.actions.gift(), { message: '当前角色已变更，请重新选择操作' });
  assert.deepEqual([...missing.requests, ...none.requests, ...gone.requests], []);
  gone.done();
});

test('半身 / 全身 flips framing through the settings save: live, no restart, she stays in place in 半身', async () => {
  const h = harness({ status: 200 });
  writeFileSync(h.configPath, JSON.stringify({ stay_mode: 'roam', character: 'aster' }));
  await h.shell.actions.framing();
  assert.deepEqual(JSON.parse(readFileSync(h.configPath, 'utf8')), { character: 'aster', framing: 'bust', stay_mode: 'roam' });
  assert.deepEqual(h.calls, ['renderLive framing', 'pushState']);
  assert.deepEqual(h.requests.map((r) => r.json), [{ stay_in_place: true, sit_window_top: true, hold_window_edge: true, bust_framing: true }]);
  await h.shell.actions.framing();
  assert.equal(JSON.parse(readFileSync(h.configPath, 'utf8')).framing, 'full');
  assert.deepEqual(h.calls.slice(2), ['renderLive framing', 'pushState']);
  assert.deepEqual(h.requests[1]!.json, { stay_in_place: false, sit_window_top: true, hold_window_edge: true });
  writeFileSync(h.configPath, '[1]');
  await assert.rejects(h.shell.actions.framing(), (e) => e instanceof BridgeFailure && e.code === 'failed');
  assert.match(h.lines.at(-1)!, /^framing not saved: /);
  h.done();
});
