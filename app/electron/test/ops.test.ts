import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { type Handler, handle } from '../src/common/bridge.ts';
import { type EventFeed, FeedSource, silentSource } from '../src/common/feed.ts';
import { type Cancel, PageSession, type StreamEvent } from '../src/common/page.ts';
import { checkRequest, HandleRequired, isExportPath, isWellFormed, RouteTable, swapHandles } from '../src/common/routes.ts';
import type { ServiceView } from '../src/common/runtime.ts';
import { canonicalHotkey, current, desktopHotkeys, hotkeyName, parseChanges, planSave, Rejection, schema, snapshot, webHotkey } from '../src/common/settings.ts';
import type { HandedItem } from '../src/common/stack-cards.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { AgentdClient } from '../src/main/agentd/client.ts';
import { CAMERA_OFFERS } from '../src/main/camera/shell.ts';
import { DropHandover } from '../src/main/handover/drop.ts';
import { bundleBuild } from '../src/main/ops/app.ts';
import type { AvatarHost } from '../src/main/ops/avatar.ts';
import { reloadAvatar } from '../src/main/ops/holding.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';
import { writeObject } from '../src/main/ops/settings.ts';
import { coalescedRestart } from '../src/main/ops/supervisor.ts';
import { fileFilter, localPath } from '../src/main/platform/index.ts';

const page0 = { mainFrame: true, origin: ORIGIN };

/** An AgentStore stand-in the test drives. */
class FakeFeed implements EventFeed {
  events = new Set<(e: StreamEvent) => void>();
  reloads = new Set<() => void>();
  subscribe(onEvent: (e: StreamEvent) => void): Cancel {
    this.events.add(onEvent);
    return () => this.events.delete(onEvent);
  }
  onReload(onReload: () => void): Cancel {
    this.reloads.add(onReload);
    return () => this.reloads.delete(onReload);
  }
  send(e: StreamEvent): void {
    for (const h of [...this.events]) h(e);
    if (e.event === 'gap' || e.event === 'reset') for (const h of [...this.reloads]) h();
  }
}

const ev = (id: string | null, event = 'feed', data = '{}'): StreamEvent => ({ event, id, data });

test('feed hands a page the live events and a reload after each gap or reset', () => {
  const feed = new FakeFeed(), source = new FeedSource(feed);
  feed.send(ev('e1-1'));
  const got: string[] = [];
  let reloads = 0;
  const cancel = source.subscribe((e) => got.push(e.event), () => { reloads += 1; });
  assert.deepEqual(got, [], 'nothing from before it subscribed');
  feed.send(ev('e1-2'));
  feed.send(ev(null, 'gap'));
  assert.deepEqual(got, ['feed', 'gap']);
  assert.equal(reloads, 1);
  feed.send(ev(null, 'reset', '{"stream_epoch":"e2","latest_seq":0}'));
  assert.equal(reloads, 2);
  cancel();
  feed.send(ev('e2-1'));
  feed.send(ev(null, 'gap'));
  assert.equal(got.length, 3);
  assert.equal(reloads, 2);
  assert.equal(feed.events.size + feed.reloads.size, 0);
});

test('a page session drops pushes of an ended document and cancels its subscriptions', () => {
  const pushed: unknown[] = [];
  const page = new PageSession((...a) => pushed.push(a));
  const feed = new FakeFeed(), source = new FeedSource(feed);
  page.subscribe(page.generation, 'feed', 1, source);
  feed.send(ev('e-1'));
  assert.deepEqual(pushed, [[1, 'feed', 'event', ev('e-1')]]);
  page.end();
  feed.send(ev('e-2'));
  assert.equal(pushed.length, 1);
  assert.equal(feed.events.size, 0);
  page.subscribe(0, 'feed', 2, source);
  assert.equal(feed.events.size, 0, 'an old generation subscribes nothing');
  page.pushRoute('settings');
  page.onRoute(page.generation, 3);
  assert.deepEqual(pushed.at(-1), [3, 'route', 'event', { event: 'route', id: null, data: 'settings' }]);
  page.offRoute(page.generation, 3);
  page.pushRoute('home');
  page.onRoute(page.generation, 4);
  assert.deepEqual(pushed.at(-1), [4, 'route', 'event', { event: 'route', id: null, data: 'home' }]);
});

test('agentd.request refuses before sending', () => {
  const table = new RouteTable(routes);
  const code = (method: unknown, path: unknown, body: unknown = null) => {
    const r = checkRequest(table, 'main', method, path, body);
    return r.ok ? 'ok' : r.reply.error.code;
  };
  assert.equal(code('GET', '/health'), 'ok');
  assert.equal(code('get', '/health'), 'invalid_method');
  assert.equal(code('GET', '/a/../health'), 'invalid_path');
  assert.equal(code('GET', '//health'), 'invalid_path');
  assert.equal(code('GET', '/nope'), 'unclassified_route');
  assert.equal(code('GET', '/feed'), 'route_class');
  assert.equal(code('GET', '/characters/si/motion-graph?x=1'), 'ok');
  assert.equal(code('GET', '/characters/SI/motion-graph'), 'unclassified_route');
  assert.equal(code('POST', '/sessions', [1]), 'invalid_body');
  assert.equal(checkRequest(table, 'stack', 'GET', '/health', null).ok, false);
  const picked = new Map([['h1', { purpose: 'session_cwd', path: '/work' }]]);
  assert.deepEqual(swapHandles('POST', '/sessions', { cwd: { handle: 'h1' } }, picked).body, { cwd: '/work' });
  assert.throws(() => swapHandles('POST', '/sessions', { cwd: '/work' }, picked));
  assert.deepEqual(swapHandles('PUT', '/character/runtime', { workspace_dir: { handle: 'h1' } }, picked).body,
    { workspace_dir: '/work' });
  assert.throws(() => swapHandles('PUT', '/character/runtime', { workspace_dir: '/work' }, picked));
  assert.throws(() => swapHandles('POST', '/say', { cwd: null }, picked));
  const base = new Map([['h2', { purpose: 'voice_base', path: '/downloads/GSV.CPP' }], ...picked]);
  assert.deepEqual(swapHandles('POST', '/voice/base/import', { folder: { handle: 'h2' } }, base).body,
    { folder: '/downloads/GSV.CPP' });
  for (const folder of ['/downloads/GSV.CPP', { handle: 'h1' }, undefined]) {
    assert.throws(() => swapHandles('POST', '/voice/base/import', { folder }, base), HandleRequired);
  }
  const files = new Map([['h3', { purpose: 'voice_model', path: '/downloads/breeze.gguf' }], ['h4', { purpose: 'voice_reference', path: '/clips/a.wav' }]]);
  assert.deepEqual(swapHandles('POST', '/voice/models/import', { path: { handle: 'h3' } }, files).body, { path: '/downloads/breeze.gguf' });
  assert.throws(() => swapHandles('POST', '/voice/models/import', { path: { handle: 'h4' } }, files), HandleRequired);
  const refs = '^/characters/([a-z0-9_-]{1,64})/voice/references$';
  assert.deepEqual(swapHandles('POST', refs, { path: { handle: 'h4' }, text: '你好', language: 'zh' }, files).body,
    { path: '/clips/a.wav', text: '你好', language: 'zh' });
  assert.throws(() => swapHandles('POST', refs, { path: '/clips/a.wav', text: '你好', language: 'zh' }, files), HandleRequired);
});

test('agentd.request and an export check the path the client sends: one that URL parsing changes is refused', () => {
  const table = new RouteTable(routes);
  const code = (method: string, path: string, body: unknown = null) => {
    const r = checkRequest(table, 'main', method, path, body);
    return r.ok ? 'ok' : r.reply.error.code;
  };
  // `new URL` reads `%2e%2e` as `..` and `\` as `/`: these would reach PUT /character/runtime and PUT /behavior/switches.
  assert.equal(code('PUT', '/schedules/%2e%2e\\character\\runtime', { executable: '/tmp/evil' }), 'invalid_path');
  assert.equal(code('PUT', '/schedules/%2e%2e\\behavior\\switches', {}), 'invalid_path');
  assert.equal(code('PUT', '/schedules/%2E%2E%2Fcharacter%2Fruntime', {}), 'ok', 'an encoded slash stays in the segment');
  assert.equal(code('GET', '/trace/turns/.'), 'invalid_path');
  assert.equal(code('GET', '/trace/turns?since=2026-11-20T10%3A00%3A00%2B08%3A00&limit=200'), 'ok');
  assert.equal(code('DELETE', '/memory/facts/own:f%201%2F2?expected_version=3'), 'ok');
  assert.equal(code('GET', `/observation/sources?${new URLSearchParams({ kind: 'work_events', query: '会议 纪要' })}`), 'ok');
  assert.equal(isExportPath('/trace/turns/t-1?with_text=1'), true);
  assert.equal(isExportPath('/trace/turns/%2e%2e\\%2e%2e\\memory'), false, 'would GET /memory');
  assert.equal(isExportPath('/memory/export?owner=aster'), true);
  assert.equal(isExportPath('/memory/export?owner=shared'), true);
  assert.equal(isExportPath(`/memory/export?owner=${encodeURIComponent('own:a/b')}`), true);
  assert.equal(isExportPath('/memory/export?owner='), false);
  assert.equal(isExportPath('/memory/export?owner=a&scope=all'), false);
  assert.equal(isExportPath('/memory/export?owner=a/b'), false);
});

test('hot keys convert between the page caps and config.json names', () => {
  assert.equal(hotkeyName('⌃⌥H', false), 'control+option+h');
  assert.equal(hotkeyName('⌃Space', false), 'control+space');
  assert.equal(hotkeyName('F5', false), 'f5');
  assert.equal(hotkeyName('⇧A', false), null);
  assert.equal(hotkeyName('⌃⌃A', false), null);
  assert.equal(hotkeyName('右⌥', false), null);
  assert.equal(hotkeyName('右⌥', true), 'right_option');
  assert.equal(webHotkey('ctrl+alt+space'), '⌃⌥Space');
  assert.equal(webHotkey('control+nope'), null);
});

test('right Ctrl alone is a hot key on Windows only, and only for 按住说话; right Option stays on both', () => {
  assert.equal(canonicalHotkey('RIGHT_CONTROL', 'windows'), 'right_control');
  assert.equal(canonicalHotkey('right_control'), null);
  assert.equal(canonicalHotkey('right_option', 'windows'), 'right_option');
  assert.equal(webHotkey('right_control', 'windows'), '右⌃');
  assert.equal(webHotkey('right_control', 'mac'), null);
  assert.equal(hotkeyName('右⌃', true, 'windows'), 'right_control');
  assert.equal(hotkeyName('右⌃', false, 'windows'), null);
  assert.equal(hotkeyName('右⌃', true, 'mac'), null);
  assert.equal(hotkeyName('右⌥', true, 'windows'), 'right_option');
  const ptt = (saved: Record<string, string>, platform: 'mac' | 'windows') => current(saved, null, platform);
  assert.equal(ptt({}, 'windows').values.voice_hotkey, 'right_control');
  assert.equal(ptt({}, 'mac').values.voice_hotkey, 'right_option');
  assert.equal(ptt({ voice_hotkey: 'right_option' }, 'windows').values.voice_hotkey, 'right_option');
  assert.deepEqual(ptt({ voice_hotkey: 'right_control' }, 'mac').broken, { hk_ptt: 'right_control' });
  assert.deepEqual(ptt({ hotkey_look: 'right_control' }, 'windows').broken, { hk_look: 'right_control' });
  const def = (platform: 'mac' | 'windows') => schema(platform).find((r) => r.id === 'hk_ptt')!.default;
  assert.equal(def('windows'), '右⌃');
  assert.equal(def('mac'), '右⌥');
  assert.deepEqual(parseChanges({ hk_ptt: '右⌃' }, () => {}, 'windows'), { voice_hotkey: 'right_control' });
  assert.equal((snapshot({ voice_hotkey: 'right_control' }, null, true, 'windows') as { saved: Record<string, unknown> }).saved.hk_ptt, '右⌃');
});

function context(dir: string, extra: Partial<OpsContext> = {}): OpsContext {
  return {
    surface: 'main', routes, config: { path: join(dir, 'config.json'), supportDir: dir, devResources: null }, agentd: null,
    store: null, diag: null, supervisor: null, library: null, confirm: async () => true,
    shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} },
    clipboard: { writeText: () => {} },
    dialog: { pickFile: async () => '/picked/file', pickFolder: async () => '/picked', saveFile: async () => true },
    app: { version: '0', os: 'test' }, loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource, log: () => {},
    ...extra,
  };
}

async function callOp(ops: ReadonlyMap<string, Handler<PageSession>>, op: string, args: unknown[] = [], page = new PageSession(() => {}),
  surface: 'main' | 'onboarding' = 'main') {
  return handle(surface, page0, { op, args }, ops, page);
}

test('复制诊断信息 is a summary: version, build, platform, process states, error codes with their counts, no free text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'diag-'));
  try {
    mkdirSync(join(dir, 'logs'));
    writeFileSync(join(dir, 'logs', 'error.jsonl'), [
      { t: '2026-12-03T10:00:00.000+08:00', component: 'host', code: 'host_exit', message: 'status=1', detail: '用户的文档 秘密.txt', count: 2 },
      { t: '2026-12-03T10:01:00.000+08:00', component: 'page', code: 'page_exception', message: 'Uncaught 窗口 秘密', count: 1 },
      { t: '2026-12-03T10:05:00.000+08:00', component: 'host', code: 'host_exit', message: 'status=1', detail: '/Users/u/秘密.txt', count: 1 },
    ].map((r) => JSON.stringify(r)).join('\n') + '\nnot json\n');
    writeFileSync(join(dir, 'logs', 'companion.log'), 'open /Users/u/秘密.txt failed\nSTATUS agentd=running\n');
    writeFileSync(join(dir, 'logs', 'avatar.log'), 'window 秘密 文档\n');
    let copied = '';
    const ops = registry({ ...context(dir), clipboard: { writeText: (text) => { copied = text; } }, app: { version: '1.2', os: 'macOS 26.2', build: '77' },
      supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, restartSoon: () => {}, restart: () => {},
        avatar: () => ({ kind: 'failed', reason: '打开 秘密.txt 失败', code: 'host_exit', detail: '秘密' }) } });
    assert.deepEqual(await handle('main', page0, { op: 'app.action', args: ['copy_diagnostics'] }, ops, new PageSession(() => {})), { ok: true, value: null });
    assert.doesNotMatch(copied, /秘密|status=1|Uncaught|\/Users/);
    assert.deepEqual(copied.split('\n'), ['Agentic Complex 1.2 (77)', '平台 macOS 26.2', '', '子进程', 'agentd: running', 'avatar: failed(host_exit)', '',
      '错误码（error.jsonl：次数 · 最近一次）', 'host host_exit ×3 · 2026-12-03T10:05:00.000+08:00', 'page page_exception ×1 · 2026-12-03T10:01:00.000+08:00', '',
      '错误行数：companion.log 1，agentd.log 0']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings.save writes the changed keys and refuses launch keys and bad values', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-'));
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ python: '/usr/bin/python3', render_camera_yaw: 15, hotkey_look: 'bogus+' }));
    const ops = registry(context(dir)), page = new PageSession(() => {});
    const call = (op: string, ...args: unknown[]) => handle('main', page0, { op, args }, ops, page);
    const read = await call('settings.read');
    assert.ok(read.ok);
    const snap = read.value as { saved: Record<string, unknown>; statuses: Record<string, string> };
    assert.equal(snap.saved['rnd.yaw'], 15);
    assert.equal(snap.saved.hk_look, '⌃⌥L');
    assert.match(snap.statuses.hk_look!, /bogus\+/);
    assert.deepEqual(await call('settings.save', { mute: true, 'rnd.yaw': 30 }),
      { ok: true, value: { restart: 'none', notApplied: [] } });
    const file = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(file.mute, true);
    assert.equal(file.render_camera_yaw, 30);
    assert.equal(file.python, '/usr/bin/python3');
    const refused = await call('settings.save', { python: '/x' });
    assert.ok(refused.ok);
    assert.match((refused.value as { error: string }).error, /启动参数/);
    const bad = await call('settings.save', { appTheme: 'nope' });
    assert.ok(bad.ok);
    assert.match((bad.value as { error: string }).error, /可选值：system（跟随系统）/);
    assert.deepEqual(await call('settings.save', { hk_quick: '⌃⌥H' }),
      { ok: true, value: { restart: 'none', notApplied: [], error: '⌃⌥H 已被「显示或隐藏角色」占用' } });
    assert.deepEqual(await call('settings.validateHotkey', 'hk_quick', '⌘K'), { ok: true, value: { ok: false, conflictWith: '搜索' } });
    assert.deepEqual(await call('settings.validateHotkey', 'mute', '⌃A'), { ok: false, error: { code: 'unknown_setting', detail: 'mute' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings.validateHotkey on Windows finds a clash with the Windows defaults and refuses Ctrl+K', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-'));
  try {
    writeFileSync(join(dir, 'config.json'), '{}');
    const ops = registry({ ...context(dir), platform: 'windows' }), page = new PageSession(() => {});
    const call = (op: string, ...args: unknown[]) => handle('main', page0, { op, args }, ops, page);
    assert.deepEqual(await call('settings.validateHotkey', 'hk_quick', '⌃⌥H'), { ok: true, value: { ok: false, conflictWith: '显示或隐藏角色' } });
    assert.deepEqual(await call('settings.validateHotkey', 'hk_quick', '⌃K'), { ok: true, value: { ok: false, conflictWith: '搜索' } });
    assert.equal(planSave({}, null, { hotkey_quick_input: 'control+option+h' }, 'windows').error, 'Ctrl+Alt+H 已被「显示或隐藏角色」占用');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a save of the behavior switches puts them with her hover buttons as they are then', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-'));
  try {
    writeFileSync(join(dir, 'config.json'), '{}');
    const got: unknown[] = [];
    let dock = true;
    const agentd = { request: async (method: string, path: string, json: unknown) => {
      got.push([method, path, json]);
      return { status: 200, body: Buffer.from('{}') };
    } } as unknown as OpsContext['agentd'];
    const ops = registry({ ...context(dir), agentd, dockOpen: () => dock }), page = new PageSession(() => {});
    const call = (op: string, ...args: unknown[]) => handle('main', page0, { op, args }, ops, page);
    assert.deepEqual(await call('settings.save', { 'beh.stay': 'stay' }), { ok: true, value: { restart: 'none', notApplied: [] } });
    dock = false;
    assert.deepEqual(await call('settings.save', { 'beh.stay': 'roam' }), { ok: true, value: { restart: 'none', notApplied: [] } });
    const switches = { sit_window_top: true, hold_window_edge: true };
    assert.deepEqual(got, [['PUT', '/behavior/switches', { stay_in_place: true, ...switches, hold_free_walks: true }],
      ['PUT', '/behavior/switches', { stay_in_place: false, ...switches }]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('services.save refuses an id or record that does not hold, with its code and field, and writes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'services-'));
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ mute: true }));
    const saved: string[] = [];
    const ops = registry({ ...context(dir), services: { view: () => ({ mode: 'off', state: null, pid: null, detail: null, reachable: null }),
      start: async () => ({ ok: true, line: null }), stop: async () => ({ ok: true, line: null }), restart: async () => ({ ok: true, line: null }),
      saved: (id) => { saved.push(id); } } });
    const page = new PageSession(() => {});
    const call = (op: string, ...args: unknown[]) => handle('main', page0, { op, args }, ops, page);
    assert.deepEqual(await call('services.save', 'voice', { mode: 'off' }), { ok: true, value: { ok: false, error: 'unknown_service' } });
    const ssh = { mode: 'ssh', url: 'http://127.0.0.1:9880', ssh_host: 'gpu-box' };
    const bad: [unknown, string][] = [
      [null, ''], ['ssh', ''], [{ ...ssh, url: 'not a url' }, 'url'],
      [{ ...ssh, url: 'http://gpu-box:9880' }, 'url'], [{ ...ssh, url: 'http://127.0.0.1/tts' }, 'url'], [{ ...ssh, ssh_host: '' }, 'ssh_host'],
      ...['-oProxyCommand=touch x', 'gpu box', 'gpu\tbox', 'gpu\u0000box'].map((h): [unknown, string] => [{ ...ssh, ssh_host: h }, 'ssh_host']),
      [{ mode: 'local', url: 'http://127.0.0.1:11434/v1' }, 'command'], [{ mode: 'local', url: 'http://127.0.0.1:11434/v1', command: [''] }, 'command'],
      [{ mode: 'local', url: 'http://127.0.0.1:11434/v1', command: 'ollama serve' }, 'command'],
    ];
    for (const [record, field] of bad) {
      const reply = await call('services.save', 'tts', record);
      assert.ok(reply.ok, JSON.stringify(record));
      const value = reply.value as { ok: boolean; error: string; field: string; message: string };
      assert.deepEqual([value.ok, value.error, value.field], [false, 'invalid_record', field], JSON.stringify(record));
      assert.match(value.message, /^服务 tts /);
    }
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')), { mute: true });
    assert.deepEqual(saved, []);
    for (const op of ['services.start', 'services.stop', 'services.restart']) {
      assert.deepEqual(await call(op, 'voice'), { ok: true, value: { ok: false, error: 'unknown_service', line: null } }, op);
    }
    writeFileSync(join(dir, 'config.json'), 'not json');
    assert.deepEqual(await call('services.save', 'tts', ssh), { ok: true, value: { ok: false, error: 'config_unreadable' } });
    assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), 'not json');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('services.save writes the record whole, keeps the other keys and services, and restarts the service', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'services-'));
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ mute: true, voice_service: 'remote',
      services: { motion: { mode: 'url', url: 'http://gpu:48830' } } }));
    const saved: string[] = [];
    const ops = registry({ ...context(dir), services: { view: () => ({ mode: 'off', state: null, pid: null, detail: null, reachable: null }),
      start: async () => ({ ok: true, line: null }), stop: async () => ({ ok: true, line: null }), restart: async () => ({ ok: true, line: null }),
      saved: (id) => { saved.push(id); } } });
    const call = (op: string, ...args: unknown[]) => handle('main', page0, { op, args }, ops, new PageSession(() => {}));
    const local = { mode: 'local', url: 'http://127.0.0.1:11434/v1', command: ['ollama', 'serve'] };
    assert.deepEqual(await call('services.save', 'llm', local), { ok: true, value: { ok: true } });
    const file = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(file, { mute: true, voice_service: 'remote', services: { motion: { mode: 'url', url: 'http://gpu:48830' },
      llm: { mode: 'local', url: 'http://127.0.0.1:11434/v1', ssh_host: '', start_script: '', command: ['ollama', 'serve'], cwd: '' } } });
    assert.deepEqual(saved, ['llm']);
    const read = await call('services.read');
    assert.ok(read.ok);
    const all = read.value as Record<string, Record<string, unknown>>;
    assert.deepEqual([Object.keys(all), all.motion!.url, all.llm!.command, all.tts!.mode], [['tts', 'tts_api', 'tts_openai', 'tts_breeze', 'motion', 'mocap', 'llm'], 'http://gpu:48830',
      ['ollama', 'serve'], 'off']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a stored voice record over http to a public host is read back as it is, other services save, and saving it again says why not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'services-'));
  try {
    const insecure = { mode: 'url', url: 'http://api.example.com/v1', ssh_host: '', start_script: '', command: [], cwd: '' };
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ services: { tts_openai: insecure } }));
    const ops = registry({ ...context(dir), services: { view: () => ({ mode: 'off', state: null, pid: null, detail: null, reachable: null }),
      start: async () => ({ ok: true, line: null }), stop: async () => ({ ok: true, line: null }), restart: async () => ({ ok: true, line: null }),
      saved: () => {} } });
    const call = (op: string, ...args: unknown[]) => handle('main', page0, { op, args }, ops, new PageSession(() => {}));
    const read = await call('services.read');
    assert.ok(read.ok, JSON.stringify(read));
    assert.deepEqual((read.value as Record<string, unknown>).tts_openai, insecure);
    assert.deepEqual(await call('services.save', 'motion', { mode: 'url', url: 'http://gpu:48830' }), { ok: true, value: { ok: true } });
    assert.deepEqual(await call('services.save', 'tts_openai', insecure), { ok: true, value: { ok: false, error: 'invalid_record', field: 'url',
      message: '服务 tts_openai 的地址须使用 https://（本机或局域网可使用 http://）' } });
    assert.deepEqual(await call('services.save', 'tts_openai', { ...insecure, url: 'https://api.example.com/v1' }),
      { ok: true, value: { ok: true, ttsTokenCleared: true } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('录屏时隐藏角色 is on by default on macOS and Windows, where saving a change restarts the renderer', async () => {
  assert.equal(current({}, null, 'mac').values.hide_on_screen_capture, true);
  assert.equal(current({}, null, 'windows').values.hide_on_screen_capture, true);
  assert.equal(current({ hide_on_screen_capture: false }, null, 'windows').values.hide_on_screen_capture, false);
  assert.equal(schema('mac').find((r) => r.id === 'capHide')?.default, true);
  assert.equal(schema('windows').find((r) => r.id === 'capHide')?.default, true);
  assert.deepEqual(planSave({}, null, { hide_on_screen_capture: false }, 'mac'),
    { write: { hide_on_screen_capture: false }, effects: [], restart: 'none' });
  assert.deepEqual(planSave({}, null, { hide_on_screen_capture: true }, 'windows'), { write: {}, effects: [], restart: 'none' });
  assert.deepEqual(planSave({}, null, { hide_on_screen_capture: false }, 'windows'),
    { write: { hide_on_screen_capture: false }, effects: [{ kind: 'restartAvatar' }], restart: 'avatar' });
  // With a backend restart in the same save the renderer still restarts.
  assert.deepEqual(planSave({}, null, { hide_on_screen_capture: false, 'plugins.daily_brief': true }, 'windows').effects, [{ kind: 'restartAvatar' }]);
  const dir = mkdtempSync(join(tmpdir(), 'settings-'));
  try {
    writeFileSync(join(dir, 'config.json'), '{}');
    let restarts = 0;
    const supervisor = { state: () => ({ kind: 'running' }), pid: () => 1, restart: () => {}, avatar: () => ({ kind: 'running' }),
      restartAvatar: () => { restarts += 1; } } as OpsContext['supervisor'];
    const page = new PageSession(() => {});
    const call = (ops: ReturnType<typeof registry>, op: string, ...args: unknown[]) => handle('main', page0, { op, args }, ops, page);
    const windows = registry({ ...context(dir), supervisor, platform: 'windows' });
    const read = await call(windows, 'settings.read');
    assert.ok(read.ok);
    assert.equal((read.value as { saved: Record<string, unknown> }).saved.capHide, true);
    assert.deepEqual(await call(windows, 'settings.save', { capHide: false }), { ok: true, value: { restart: 'avatar', notApplied: [] } });
    assert.equal(restarts, 1);
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).hide_on_screen_capture, false);
    const mac = registry({ ...context(dir), supervisor });
    assert.deepEqual(await call(mac, 'settings.save', { capHide: true }), { ok: true, value: { restart: 'none', notApplied: [] } });
    assert.equal(restarts, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('更新渠道 never saved is the channel the build was packed with; a saved one wins, and saving the other one keeps it', async () => {
  assert.equal(current({}, null).values.update_channel, 'stable');
  assert.equal(current({}, null, 'mac', {}, 'beta').values.update_channel, 'beta');
  assert.equal(current({ update_channel: 'stable' }, null, 'mac', {}, 'beta').values.update_channel, 'stable');
  assert.equal(current({ update_channel: 'beta' }, null, 'windows', {}, 'stable').values.update_channel, 'beta');
  assert.deepEqual(planSave({}, null, { update_channel: 'stable' }, 'mac', {}, 'beta'), { write: { update_channel: 'stable' }, effects: [], restart: 'none' });
  assert.deepEqual(planSave({}, null, { update_channel: 'beta' }, 'mac', {}, 'beta'), { write: {}, effects: [], restart: 'none' });
  const dir = mkdtempSync(join(tmpdir(), 'settings-'));
  try {
    writeFileSync(join(dir, 'config.json'), '{}');
    const page = new PageSession(() => {});
    const call = (ops: ReturnType<typeof registry>, op: string, ...args: unknown[]) => handle('main', page0, { op, args }, ops, page);
    const beta = registry({ ...context(dir), app: { version: '0', os: 'test', updateChannel: 'beta' } });
    const saved = async (ops: ReturnType<typeof registry>) => {
      const read = await call(ops, 'settings.read');
      assert.ok(read.ok);
      return (read.value as { saved: Record<string, unknown> }).saved.updateChannel;
    };
    assert.equal(await saved(registry(context(dir))), 'stable');
    assert.equal(await saved(beta), 'beta');
    assert.deepEqual(await call(beta, 'settings.save', { updateChannel: 'stable' }), { ok: true, value: { restart: 'none', notApplied: [] } });
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).update_channel, 'stable');
    assert.equal(await saved(beta), 'stable');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a picked folder reaches agentd.request only as its handle, once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'files-'));
  try {
    const ops = registry(context(dir)), page = new PageSession(() => {});
    const picked = await handle('main', page0, { op: 'files.pickFolder', args: [{ purpose: 'session_cwd' }] }, ops, page);
    assert.ok(picked.ok);
    const { handle: h, displayName } = picked.value as { handle: string; displayName: string };
    assert.equal(displayName, 'picked');
    assert.deepEqual(page.picked.get(h), { purpose: 'session_cwd', path: '/picked' });
    assert.deepEqual(await handle('main', page0, { op: 'files.pickFolder', args: [{ purpose: 'scope_file' }] }, ops, page),
      { ok: false, error: { code: 'invalid_args', detail: 'purpose' } });
    const base = await handle('main', page0, { op: 'files.pickFolder', args: [{ purpose: 'voice_base' }] }, ops, page);
    assert.ok(base.ok);
    assert.deepEqual(page.picked.get((base.value as { handle: string }).handle), { purpose: 'voice_base', path: '/picked' });
    page.end();
    assert.equal(page.picked.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a scope reads only what the shell issued: a picked handle or the handle on a native drop card, never a path from the page',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scopes-'));
    try {
      const sent: unknown[] = [];
      const agentd = {
        request: async (_method: string, _path: string, body: unknown) => {
          sent.push(body);
          return { status: 201, body: Buffer.from(JSON.stringify({ scope_id: 's1', ...(body as object) })) };
        },
      } as unknown as OpsContext['agentd'];
      const cards: HandedItem[][] = [];
      const drops = new DropHandover({ desktop: () => ({ addDrop: (items) => cards.push(items), notice: () => {} }),
        importMotion: async () => ({ ok: true, action: {} }), dance: () => true, log: () => {} });
      const ops = registry({ ...context(dir), agentd, dropped: drops.dropped }), page = new PageSession(() => {});
      const scope = async (body: unknown) =>
        (await handle('main', page0, { op: 'agentd.request', args: ['POST', '/agent/scopes', body] }, ops, page)) as
          { ok: true; value: { status: number; error?: { code: string; detail: string } } };
      const never = join(dir, 'never-picked');
      mkdirSync(never);
      assert.deepEqual((await scope({ files: [never] })).value, { status: 0, body: null, error: { code: 'handle_required', detail: 'files' } });
      assert.deepEqual(sent, [], 'a path no picker or drop issued never reaches agentd');

      drops.drop({ items: [{ kind: 'file', path: '/d/notes.md' }, { kind: 'text', text: 'hi' }], x: 0, y: 0, truncated: false });
      const item = cards[0]![0]!;
      assert.ok(item.kind === 'file' && typeof item.handle === 'string');
      assert.deepEqual(cards[0]![1], { kind: 'text', text: 'hi' });
      // Each of the card's actions may make a scope, from the stack and from the bubble.
      assert.equal((await scope({ files: [{ handle: item.handle }] })).value.status, 201);
      assert.equal((await scope({ files: [{ handle: item.handle }] })).value.status, 201);
      assert.deepEqual(sent, [{ files: ['/d/notes.md'] }, { files: ['/d/notes.md'] }]);
      assert.equal((await scope({ roots: [{ handle: item.handle }] })).value.error?.code, 'handle_required', 'a drop is no picked root');
      assert.equal((await scope({ files: [{ handle: 'MADE-UP' }] })).value.error?.code, 'handle_required');

      const picked = await handle('main', page0, { op: 'files.pickFile', args: [{ purpose: 'scope_file' }] }, ops, page);
      assert.ok(picked.ok);
      const h = (picked.value as { handle: string }).handle;
      assert.equal((await scope({ files: [{ handle: h }, { handle: item.handle }] })).value.status, 201);
      assert.deepEqual(sent.at(-1), { files: ['/picked/file', '/d/notes.md'] });
      assert.equal((await scope({ files: [{ handle: h }] })).value.error?.code, 'handle_required', 'a picked handle is used once');
      assert.equal(sent.length, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

test('a TTS address saved with another origin deletes the token installed for the old service, and the reply says so', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'services-'));
  try {
    const token = join(dir, 'tts-token.ref');
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ services: { tts: { mode: 'url', url: 'http://127.0.0.1:19888' } } }));
    writeFileSync(token, 'first-reference\n', { mode: 0o600 });
    const ops = registry(context(dir)), page = new PageSession(() => {});
    const save = (url: string, mode = 'url') => handle('main', page0, { op: 'services.save', args: ['tts', { mode, url }] }, ops, page);
    assert.deepEqual(await save('http://127.0.0.1:19888/v2'), { ok: true, value: { ok: true } });
    assert.ok(existsSync(token), 'the same service');
    assert.deepEqual(await save('https://127.0.0.1:19888'), { ok: true, value: { ok: true, ttsTokenCleared: true } }, 'another scheme');
    assert.equal(readFileSync(join(dir, 'tts-token.revoked'), 'utf8').trim(), 'first-reference');
    assert.ok(!existsSync(token), 'the next start sends the first service\'s token to no one');
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).services.tts.url, 'https://127.0.0.1:19888');
    writeFileSync(token, 'second-reference\n', { mode: 0o600 });
    assert.deepEqual(await save('https://gpu-box:19888'), { ok: true, value: { ok: true, ttsTokenCleared: true } }, 'another host');
    assert.ok(!existsSync(token));
    assert.deepEqual(await save('https://gpu-box:19888', 'off'), { ok: true, value: { ok: true, ttsTokenCleared: true } }, 'off');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a TTS service reached through another SSH host, or switched between ssh, local and an address, deletes the old token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'services-'));
  try {
    const token = join(dir, 'tts-token.ref'), url = 'http://127.0.0.1:19888';
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ services: { tts: { mode: 'ssh', url, ssh_host: 'gpu-a' } } }));
    const ops = registry(context(dir)), page = new PageSession(() => {});
    const steps: [Record<string, unknown>, boolean][] = [
      [{ mode: 'ssh', ssh_host: 'gpu-a' }, false], [{ mode: 'ssh', ssh_host: 'gpu-b' }, true], [{ mode: 'local', command: ['serve'] }, true],
      [{ mode: 'local', command: ['serve', '--fast'] }, false], [{ mode: 'url' }, true], [{ mode: 'ssh', ssh_host: 'gpu-b' }, true],
    ];
    for (const [record, cleared] of steps) {
      writeFileSync(token, 'reference\n', { mode: 0o600 });
      const reply = await handle('main', page0, { op: 'services.save', args: ['tts', { url, ...record }] }, ops, page);
      assert.deepEqual(reply, { ok: true, value: { ok: true, ...(cleared && { ttsTokenCleared: true }) } }, JSON.stringify(record));
      assert.equal(existsSync(token), !cleared, JSON.stringify(record));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tts_api, tts_openai and tts_breeze each delete their own token on a new address and leave the other voice records\' alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'services-'));
  try {
    const refs = ['tts', 'tts_api', 'tts_openai', 'tts_breeze'].map((id) => join(dir, `${id}-token.ref`));
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ services: { tts: { mode: 'url', url: 'http://127.0.0.1:19888' },
      tts_api: { mode: 'url', url: 'http://127.0.0.1:9880' }, tts_openai: { mode: 'url', url: 'http://127.0.0.1:8880' },
      tts_breeze: { mode: 'url', url: 'http://127.0.0.1:8090' } } }));
    for (const ref of refs) writeFileSync(ref, 'reference\n', { mode: 0o600 });
    const ops = registry(context(dir)), page = new PageSession(() => {});
    const save = (id: string, url: string) => handle('main', page0, { op: 'services.save', args: [id, { mode: 'url', url }] }, ops, page);
    assert.deepEqual(await save('tts_api', 'http://127.0.0.1:9880/v2'), { ok: true, value: { ok: true } }, 'the same service');
    assert.deepEqual(await save('tts_api', 'http://192.168.1.20:9880'), { ok: true, value: { ok: true, ttsTokenCleared: true } });
    assert.deepEqual(refs.map((r) => existsSync(r)), [true, false, true, true]);
    assert.equal(readFileSync(join(dir, 'tts_api-token.revoked'), 'utf8').trim(), 'reference');
    assert.deepEqual(await save('tts_openai', 'https://speech.example.com/v1'), { ok: true, value: { ok: true, ttsTokenCleared: true } });
    assert.deepEqual(refs.map((r) => existsSync(r)), [true, false, false, true]);
    assert.deepEqual(await save('tts_breeze', 'http://192.168.1.20:8090'), { ok: true, value: { ok: true, ttsTokenCleared: true } });
    assert.deepEqual(refs.map((r) => existsSync(r)), [true, false, false, false]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a voice token that cannot be set aside leaves config.json as it was and answers token_not_cleared', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'services-'));
  try {
    const path = join(dir, 'config.json');
    const before = JSON.stringify({ mute: true, services: { tts_openai: { mode: 'url', url: 'http://127.0.0.1:8880' } } });
    writeFileSync(path, before);
    writeFileSync(join(dir, 'tts_openai-token.ref'), 'reference\n', { mode: 0o600 });
    // A directory in the way of the rename.
    mkdirSync(join(dir, 'tts_openai-token.revoked', 'x'), { recursive: true });
    const ino = statSync(path).ino;
    const reply = await handle('main', page0, { op: 'services.save', args: ['tts_openai', { mode: 'url', url: 'http://192.168.1.20:8880' }] },
      registry(context(dir)), new PageSession(() => {}));
    assert.equal((reply as { ok: true; value: { error: string } }).value.error, 'token_not_cleared', JSON.stringify(reply));
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), JSON.parse(before));
    assert.ok(existsSync(join(dir, 'tts_openai-token.ref')));
    // The token is set aside before config.json is written, so a stop between the two never pairs the new address with it.
    assert.equal(statSync(path).ino, ino, 'config.json was never written');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('services.save writes over config.json as it is once the start script is confirmed; unreadable by then, it writes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'services-'));
  try {
    const path = join(dir, 'config.json');
    writeFileSync(path, '{}');
    let meanwhile = JSON.stringify({ mute: true, services: { motion: { mode: 'url', url: 'http://gpu:48830' } } });
    const ops = registry({ ...context(dir), confirm: async () => { writeFileSync(path, meanwhile); return true; } });
    const call = (op: string, ...args: unknown[]) => handle('main', page0, { op, args }, ops, new PageSession(() => {}));
    const ssh = { mode: 'ssh', url: 'http://127.0.0.1:9880', ssh_host: 'gpu-box', start_script: '/opt/tts/ensure.sh' };
    assert.deepEqual(await call('services.save', 'tts', ssh), { ok: true, value: { ok: true } });
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { mute: true, services: { motion: { mode: 'url', url: 'http://gpu:48830' },
      tts: { ...ssh, command: [], cwd: '' } } });
    meanwhile = 'not json';
    assert.deepEqual(await call('services.save', 'tts', { ...ssh, ssh_host: 'other-box' }), { ok: true, value: { ok: false, error: 'config_unreadable' } });
    assert.equal(readFileSync(path, 'utf8'), 'not json');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A loopback agentd stand-in that hands each request and its body to `serve`. */
function fakeAgentd(serve: (body: string, req: IncomingMessage, res: ServerResponse) => void): Server {
  return createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => serve(Buffer.concat(chunks).toString('utf8'), req, res));
  });
}

const listen = (server: Server, port = 0) => new Promise<number>((resolve) =>
  server.listen(port, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));

test('a picked handle whose request never reached agentd stays the page\'s to send again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'resend-'));
  const sent: unknown[] = [];
  const server = fakeAgentd((body, _req, res) => {
    sent.push(JSON.parse(body));
    res.writeHead(201, { 'Content-Type': 'application/json' }).end('{}');
  });
  try {
    const runtime = join(dir, 'ui-runtime.json');
    const ops = registry({ ...context(dir), agentd: new AgentdClient(runtime) }), page = new PageSession(() => {});
    const picked = await handle('main', page0, { op: 'files.pickFolder', args: [{ purpose: 'session_cwd' }] }, ops, page);
    assert.ok(picked.ok);
    const h = (picked.value as { handle: string }).handle;
    const send = async () => ((await handle('main', page0, { op: 'agentd.request', args: ['POST', '/sessions', { cwd: { handle: h } }] }, ops, page)) as
      { ok: true; value: { status: number; error?: { code: string } } }).value;
    assert.equal((await send()).error?.code, 'offline', 'no runtime file');
    assert.ok(page.picked.has(h));
    const port = await listen(server);
    await new Promise((resolve) => server.close(resolve));
    writeFileSync(runtime, JSON.stringify({ base_url: `http://127.0.0.1:${port}`, ui_token: 't' }));
    assert.equal((await send()).error?.code, 'offline', 'connection refused');
    assert.ok(page.picked.has(h));
    await listen(server, port);
    assert.equal((await send()).status, 201);
    assert.deepEqual(sent, [{ cwd: '/picked' }]);
    assert.ok(!page.picked.has(h), 'used once it arrived');
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a picked handle whose request agentd read before the connection dropped is used: sending it again needs a new pick', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dropped-'));
  const sent: unknown[] = [];
  const server = fakeAgentd((body, req) => {
    sent.push(JSON.parse(body));
    req.socket.destroy();
  });
  try {
    const runtime = join(dir, 'ui-runtime.json');
    writeFileSync(runtime, JSON.stringify({ base_url: `http://127.0.0.1:${await listen(server)}`, ui_token: 't' }));
    const ops = registry({ ...context(dir), agentd: new AgentdClient(runtime) }), page = new PageSession(() => {});
    const picked = await handle('main', page0, { op: 'files.pickFolder', args: [{ purpose: 'session_cwd' }] }, ops, page);
    assert.ok(picked.ok);
    const h = (picked.value as { handle: string }).handle;
    const send = async () => ((await handle('main', page0, { op: 'agentd.request', args: ['POST', '/sessions', { cwd: { handle: h } }] }, ops, page)) as
      { ok: true; value: { status: number; error?: { code: string } } }).value;
    assert.equal((await send()).error?.code, 'offline');
    assert.ok(!page.picked.has(h));
    assert.equal((await send()).error?.code, 'handle_required');
    assert.deepEqual(sent, [{ cwd: '/picked' }]);
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two requests at once with the same picked handle: only the first reaches agentd', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'race-'));
  try {
    const sent: unknown[] = [];
    const agentd = {
      request: async (_method: string, _path: string, body: unknown) => {
        sent.push(body);
        return { status: 201, body: Buffer.from('{}') };
      },
    } as unknown as OpsContext['agentd'];
    const ops = registry({ ...context(dir), agentd }), page = new PageSession(() => {});
    const picked = await handle('main', page0, { op: 'files.pickFolder', args: [{ purpose: 'session_cwd' }] }, ops, page);
    assert.ok(picked.ok);
    const h = (picked.value as { handle: string }).handle;
    const send = async () => ((await handle('main', page0, { op: 'agentd.request', args: ['POST', '/sessions', { cwd: { handle: h } }] }, ops, page)) as
      { ok: true; value: { status: number; error?: { code: string } } }).value;
    const replies = await Promise.all([send(), send()]);
    assert.deepEqual(replies.map((r) => r.status === 201 ? 'sent' : r.error?.code), ['sent', 'handle_required']);
    assert.deepEqual(sent, [{ cwd: '/picked' }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('trusted main surface skips decisionGate for approvals and interactions; stack still gates against agentd', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'));
  try {
    const id = 'ab12', job = 'c'.repeat(32), sent: string[] = [], asked: string[] = [];
    let yes = false;
    const approval = (o: Record<string, unknown>) => ({ request_id: id, generation: 4, tool_name: 'Bash', tool_summary: 'rm -rf build',
      kind: 'tool', dangerous: false, options: ['allow', 'deny'], status: 'pending', ...o });
    let approvals: unknown[] = [];
    const interactions = [{ request_id: job, kind: 'approval', state: 'pending', revision: 2,
      data: { questions: [{ id: 'decision', question: '是否允许这一次操作？', options: [{ label: '允许' }, { label: '拒绝' }] }],
        preview_text: 'rm -rf out', dangerous: true } }];
    const agentd = {
      request: async (method: string, path: string) => {
        sent.push(`${method} ${path}`);
        const body = path === '/approvals' ? { approvals } : path === '/agent/interactions' ? { requests: interactions } : { ok: true };
        return { status: 200, body: Buffer.from(JSON.stringify(body)) };
      },
    } as unknown as OpsContext['agentd'];

    const mainOps = registry({ ...context(dir), surface: 'main', agentd, confirm: async (text) => { asked.push(text); return yes; } });
    const mainPost = async (path: string, body: unknown) =>
      ((await handle('main', page0, { op: 'agentd.request', args: ['POST', path, body] }, mainOps, new PageSession(() => {}))) as
        { ok: true; value: { status: number; error?: { code: string } } }).value;
    approvals = [approval({ dangerous: true })];
    assert.equal((await mainPost(`/approvals/${id}/decision`, { decision: 'allow', generation: 4 })).status, 200);
    assert.equal((await mainPost(`/agent/interactions/${job}/answer`, { expected_version: 2, answers: { decision: ['允许'] } })).status, 200);
    assert.deepEqual(asked, [], 'trusted main surface opens no blocking native modal');
    assert.deepEqual(sent, [`POST /approvals/${id}/decision`, `POST /agent/interactions/${job}/answer`]);

    sent.length = 0;
    const stackAsked: string[] = [];
    const stackOps = registry({ ...context(dir), surface: 'stack', agentd, confirm: async (text) => { stackAsked.push(text); return yes; } });
    const post = async (path: string, body: unknown) =>
      ((await handle('stack', page0, { op: 'agentd.request', args: ['POST', path, body] }, stackOps, new PageSession(() => {}))) as
        { ok: true; value: { status: number; error?: { code: string } } }).value;
    yes = false;
    approvals = [approval({ dangerous: true })];
    assert.equal((await post(`/approvals/${id}/decision`, { decision: 'allow', generation: 4 })).error?.code, 'declined', 'stack');
    assert.ok(stackAsked[0]!.includes('rm -rf build'));
    assert.deepEqual(sent, ['GET /approvals'], 'no decision reaches agentd');
    assert.equal((await post(`/approvals/${id}/decision`, { decision: 'deny', generation: 4 })).status, 200, 'a deny needs no gesture');
    assert.equal(stackAsked.length, 1);
    approvals = [approval({ kind: 'dispatch', dispatch: { mode: 'read_only', prompt: '修好测试' } })];
    assert.equal((await post(`/approvals/${id}/decision`, { decision: 'allow', generation: 4, mode: 'workspace_write' })).error?.code,
      'declined', 'a dispatch let write its workspace');
    assert.equal((await post(`/agent/interactions/${job}/answer`, { expected_version: 2, answers: { decision: ['允许'] } })).error?.code,
      'declined', 'a dangerous exact-call approval');
    assert.equal(stackAsked.length, 3);
    assert.equal((await post(`/agent/interactions/${job}/answer`, { expected_version: 2, answers: { decision: ['拒绝'] } })).status, 200);
    approvals = [];
    assert.equal((await post(`/approvals/${id}/decision`, { decision: 'allow', generation: 4 })).error?.code, 'stale', 'no live approval');
    yes = true;
    approvals = [approval({ dangerous: true })];
    assert.equal((await post(`/approvals/${id}/decision`, { decision: 'allow', generation: 4 })).status, 200);
    assert.deepEqual(sent.filter((s) => s.startsWith('POST')), [`POST /approvals/${id}/decision`, `POST /agent/interactions/${job}/answer`,
      `POST /approvals/${id}/decision`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agentd.request sends the page\'s Idempotency-Key to agentd and refuses any other header', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'idem-'));
  const keys: (string | undefined)[] = [];
  const server = fakeAgentd((_body, req, res) => {
    keys.push(req.headers['idempotency-key'] as string | undefined);
    res.writeHead(201, { 'Content-Type': 'application/json' }).end('{"schedule":{}}');
  });
  try {
    const runtime = join(dir, 'ui-runtime.json');
    writeFileSync(runtime, JSON.stringify({ base_url: `http://127.0.0.1:${await listen(server)}`, ui_token: 't' }));
    const ops = registry({ ...context(dir), agentd: new AgentdClient(runtime) }), page = new PageSession(() => {});
    const post = async (headers: unknown) =>
      ((await handle('main', page0, { op: 'agentd.request', args: ['POST', '/schedules', { title: 't' }, headers] }, ops, page)) as
        { ok: true; value: { status: number; error?: { code: string } } }).value;
    const key = crypto.randomUUID();
    assert.equal((await post({ 'Idempotency-Key': key })).status, 201);
    assert.equal((await post(null)).status, 201, 'no headers');
    for (const headers of [{ Authorization: 'Bearer x' }, { 'idempotency-key': key }, { 'Idempotency-Key': key, Cookie: 'a' },
      { 'Idempotency-Key': '' }, { 'Idempotency-Key': 'k'.repeat(129) }, { 'Idempotency-Key': 'a\r\nX-Evil: 1' },
      { 'Idempotency-Key': 7 }, ['Idempotency-Key', key], 'Idempotency-Key']) {
      assert.equal((await post(headers)).error?.code, 'invalid_headers', JSON.stringify(headers));
    }
    assert.equal((await post({ 'Idempotency-Key': 'k'.repeat(128) })).status, 201, 'agentd\'s longest key');
    assert.deepEqual(keys, [key, undefined, 'k'.repeat(128)]);
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a main-window message agentd took gets its T1 marks from the reply, timed from before it was sent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'marks-'));
  try {
    const id = 'a'.repeat(32), sent: number[] = [];
    const marks: [number, Record<string, unknown> | null, number][] = [];
    const agentd = {
      request: async (_method: string, path: string) => {
        sent.push(performance.now());
        const body = path.endsWith('/messages') ? { line_id: 'l1', trace_id: 't1', generation: 3 } : { ok: true };
        return { status: path.endsWith('/messages') ? 202 : 200, body: Buffer.from(JSON.stringify(body)) };
      },
    } as unknown as OpsContext['agentd'];
    const ctx: OpsContext = { ...context(dir), agentd,
      turnMarks: { acceptedBody: (status, body, at) => { marks.push([status, body, at.monoMs]); } } };
    const ops = registry(ctx), page = new PageSession(() => {});
    const request = (method: string, path: string, body?: unknown) =>
      handle('main', page0, { op: 'agentd.request', args: [method, path, body] }, ops, page);
    assert.ok((await request('POST', `/conversations/${id}/messages`, { text: 'hi' })).ok);
    assert.equal(marks.length, 1);
    assert.deepEqual(marks[0]!.slice(0, 2), [202, { line_id: 'l1', trace_id: 't1', generation: 3 }]);
    assert.ok(marks[0]![2] <= sent[0]!, 'submitted before the request went out');
    assert.ok((await request('POST', `/conversations/${id}/activate`)).ok);
    assert.equal(marks.length, 1, 'only a message');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a page\'s write agentd took to quiet, meeting or the pause tells the shell its observation state changed; reads and refusals do not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obs-'));
  try {
    let status = 200;
    const replies: Record<string, unknown> = {
      '/observation/quiet': { quiet_until: null }, '/observation/meeting': { meeting: false }, '/observation/paused': { paused_until: null }, '/state': {},
    };
    const agentd = {
      request: async (_method: string, path: string) => ({ status, body: Buffer.from(JSON.stringify(replies[path])) }),
    } as unknown as OpsContext['agentd'];
    const told: [string, unknown][] = [];
    for (const surface of ['main', 'stack'] as const) {
      const ops = registry({ ...context(dir), surface, agentd, observationChanged: (route, body) => { told.push([route, body]); } }), page = new PageSession(() => {});
      const request = async (method: string, path: string, body?: unknown) =>
        ((await handle(surface, page0, { op: 'agentd.request', args: [method, path, body] }, ops, page)) as { ok: boolean; value?: { status: number } });
      /** The reply's own status, and what the shell was told by this one request. */
      const each = async (method: string, path: string, body?: unknown) => {
        const before = told.length;
        const r = await request(method, path, body);
        return [r.ok ? r.value?.status ?? 0 : -1, told.slice(before)];
      };
      status = 200;
      assert.deepEqual(await each('PUT', '/observation/quiet', { until: null }), [200, [['/observation/quiet', { quiet_until: null }]]], surface);
      assert.deepEqual(await each('PUT', '/observation/meeting', { on: false }), [200, [['/observation/meeting', { meeting: false }]]], surface);
      assert.deepEqual(await each('PUT', '/observation/paused', { minutes: 0 }),
        surface === 'main' ? [200, [['/observation/paused', { paused_until: null }]]] : [0, []], `${surface}: agentd keeps the pause from the desktop panels`);
      assert.deepEqual((await each('GET', '/state'))[1], [], surface);
      status = 400;
      assert.deepEqual(await each('PUT', '/observation/quiet', { until: 1 }), [400, []], surface);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a file filter names its extensions, which the Windows open panel shows only in the name', () => {
  assert.deepEqual(fileFilter('导入角色', ['acchar', 'json']),
    { name: '导入角色 (*.acchar;*.json)', extensions: ['acchar', 'json'] });
});

test('open.* takes a POSIX absolute path on macOS and drive-absolute paths only on Windows (rejecting UNC)', () => {
  assert.ok(localPath('/Users/a/out.md', 'darwin'));
  assert.ok(!localPath('C:\\Users\\a\\out.md', 'darwin'));
  assert.ok(localPath('C:\\Users\\a\\out.md', 'win32'));
  assert.ok(localPath('C:/Users/a/out.md', 'win32'));
  assert.ok(localPath('d:\\x', 'win32'));
  for (const bad of ['/tmp/a.md', '\\\\server\\share\\a.md', '//server/share/a.md', '\\\\server', '\\\\server\\', 'C:a.md', 'a.md',
    'C:\\a\\..\\b.md', 'C:\\a/../b.md', 'C:\\a\u0007.md', `C:\\${'x'.repeat(4094)}`, '\\\\.\\pipe\\a.md',
    '\\\\.\\PhysicalDrive0\\a.md', '\\\\?\\C:\\a.md', '\\\\?\\UNC\\server\\share\\a.md', '\\\\?/C:/a.md']) {
    assert.ok(!localPath(bad, 'win32'), bad);
  }
});

test('isWellFormed applies .., // and ; checks only to pathname, allowing them in query strings', () => {
  assert.ok(isWellFormed('/trace?q=a..b&url=https://example.com&x=1;2'));
  assert.ok(!isWellFormed('/trace/../secret'));
  assert.ok(!isWellFormed('/trace//all'));
  assert.ok(!isWellFormed('/trace;matrix=1?q=ok'));
  assert.ok(!isWellFormed('/trace?q=ok#frag'));
});

test('a save that needs a new renderer restarts it on macOS too; frame-rate caps and hot keys reach the running shell', async () => {
  assert.deepEqual(planSave({}, null, { render_aa: 'ssaa' }, 'mac'),
    { write: { render_aa: 'ssaa', render_quality: 'custom' }, effects: [{ kind: 'restartAvatar' }], restart: 'avatar' });
  // The renderer reads 说话时有表情 only from its launch arguments.
  assert.deepEqual(planSave({}, null, { speech_expressions: false }, 'mac'),
    { write: { speech_expressions: false }, effects: [{ kind: 'restartAvatar' }], restart: 'avatar' });
  assert.deepEqual(planSave({}, null, { render_fps: '30' }, 'mac').effects, [{ kind: 'fps' }]);
  assert.deepEqual(planSave({}, null, { hotkey_quick_input: 'control+option+k' }, 'mac').effects,
    [{ kind: 'hotkeys', saved: [['hotkey_quick_input', 'control+option+k']] }]);
  // A key that moves to another changed one's old key registers again after the rest.
  assert.deepEqual(planSave({}, null, { hotkey_look: 'control+option+space', hotkey_quick_input: 'control+option+k' }, 'mac').effects,
    [{ kind: 'hotkeys', saved: [['hotkey_look', 'control+option+space'], ['hotkey_quick_input', 'control+option+k'],
      ['hotkey_look', 'control+option+space']] }]);
  const dir = mkdtempSync(join(tmpdir(), 'settings-'));
  try {
    writeFileSync(join(dir, 'config.json'), '{}');
    const calls: string[] = [];
    const supervisor = { state: () => ({ kind: 'running' }), pid: () => 1, restart: () => {}, avatar: () => ({ kind: 'running' }),
      restartAvatar: () => { calls.push('restart'); } } as OpsContext['supervisor'];
    const saved = { fps: () => { calls.push('fps'); }, hotkey: (key: string, name: string) => { calls.push(`${key}=${name}`); } };
    const ops = registry({ ...context(dir), supervisor, saved }), page = new PageSession(() => {});
    const call = (op: string, ...args: unknown[]) => handle('main', page0, { op, args }, ops, page);
    assert.deepEqual(await call('settings.save', { 'rnd.aa': 'ssaa' }), { ok: true, value: { restart: 'avatar', notApplied: [] } });
    assert.deepEqual(await call('settings.save', { 'rnd.fps': '45', hk_quick: '⌃⌥K' }), { ok: true, value: { restart: 'none', notApplied: [] } });
    assert.deepEqual(calls, ['restart', 'fps', 'hotkey_quick_input=control+option+k']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a save of the touch switches or of live render settings reaches the running shell', async () => {
  for (const key of ['touch_regions', 'head_pat', 'cheek_pinch', 'greet_on_resume']) {
    // 捏脸 is off by default, the others on.
    assert.deepEqual(planSave({}, null, { [key]: key === 'cheek_pinch' }, 'mac').effects, [{ kind: 'touch' }], key);
  }
  assert.deepEqual(planSave({}, null, { render_outline: 'subtle', render_dof: 'closeup', render_camera_yaw: 15 }, 'mac').effects,
    [{ kind: 'renderLive', keys: ['render_outline', 'render_camera_yaw', 'render_dof'] }]);
  // 半身 or 全身 goes out live with the switches, no restart; a restart reads the new values itself.
  assert.deepEqual(planSave({}, null, { framing: 'bust' }, 'mac'), { write: { framing: 'bust' }, restart: 'none',
    effects: [{ kind: 'behaviorSwitches', keys: ['framing'] }, { kind: 'renderLive', keys: ['framing'] }] });
  assert.deepEqual(planSave({ framing: 'bust' }, null, { framing: 'full' }, 'mac').effects,
    [{ kind: 'behaviorSwitches', keys: ['framing'] }, { kind: 'renderLive', keys: ['framing'] }]);
  assert.deepEqual(planSave({}, null, { stay_mode: 'stay' }, 'mac').effects, [{ kind: 'behaviorSwitches', keys: ['stay_mode'] }]);
  assert.throws(() => parseChanges({ 'beh.stay': 'bust' }, () => {}), Rejection);
  // 半身's camera is live too.
  assert.deepEqual(planSave({}, null, { bust_camera_yaw: 10, bust_camera_pitch: -25, bust_camera_distance: 2, bust_camera_fov: 50 }, 'mac'), {
    write: { bust_camera_yaw: 10, bust_camera_pitch: -25, bust_camera_distance: 2, bust_camera_fov: 50 }, restart: 'none',
    effects: [{ kind: 'renderLive', keys: ['bust_camera_yaw', 'bust_camera_pitch', 'bust_camera_distance', 'bust_camera_fov'] }] });
  assert.deepEqual(planSave({}, null, { render_outline: 'subtle', render_aa: 'ssaa' }, 'mac').effects, [{ kind: 'restartAvatar' }]);
  assert.deepEqual(planSave({}, null, { render_dof: 'closeup', cheek_pinch: true, greet_on_resume: false }, 'mac').effects,
    [{ kind: 'renderLive', keys: ['render_dof'] }, { kind: 'touch' }]);
  const dir = mkdtempSync(join(tmpdir(), 'settings-'));
  try {
    writeFileSync(join(dir, 'config.json'), '{}');
    const calls: string[] = [];
    const saved = { fps: () => { calls.push('fps'); }, hotkey: () => {}, touch: () => { calls.push('touch'); },
      renderLive: (keys: string[]) => { calls.push(`renderLive=${keys.join(',')}`); } };
    const ops = registry({ ...context(dir), saved }), page = new PageSession(() => {});
    const call = (op: string, ...args: unknown[]) => handle('main', page0, { op, args }, ops, page);
    assert.deepEqual(await call('settings.save', { 'beh.pat': false, 'rnd.outline': 'subtle' }), { ok: true, value: { restart: 'none', notApplied: [] } });
    assert.deepEqual(calls, ['renderLive=render_outline', 'touch']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a save of 看向鼠标 or 拖动惯性 sets that action switch: sent to the current character, stored for the others', async () => {
  assert.deepEqual(planSave({}, null, { look_at_cursor: false, drag_inertia: false }, 'mac').effects,
    [{ kind: 'actionSwitch', id: 'drag_sway', on: false }, { kind: 'actionSwitch', id: 'look_cursor', on: false }]);
  const dir = mkdtempSync(join(tmpdir(), 'switches-'));
  try {
    const character = (id: string) => ({ id, name: id, avatar_app: join(dir, 'Avatar.app') });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ agentd_dir: dir, python: process.execPath, agentd_port: 48810,
      support_dir: dir, agentd_state_dir: join(dir, 'state'), characters: [character('si'), character('cedar'), character('ember'), character('lifeng')],
      action_switches: { si: { look_cursor: true, wave: true }, cedar: { wave: false }, lifeng: { drag_sway: true } } }));
    const sent: [string, Record<string, boolean>][] = [];
    const looks = { saveSwitches: async (c: string, switches: Record<string, boolean>) => {
      sent.push([c, switches]);
      return { character: c, switches, adjusted: [] };
    } } as unknown as OpsContext['looks'];
    const avatar = { currentCharacter: 'si' } as unknown as AvatarHost;
    const ops = registry({ ...context(dir), looks, avatar }), page = new PageSession(() => {});
    const call = (op: string, ...args: unknown[]) => handle('main', page0, { op, args }, ops, page);
    assert.deepEqual(await call('settings.save', { 'beh.inertia': false }), { ok: true, value: { restart: 'none', notApplied: [] } });
    assert.deepEqual(sent, [['si', { look_cursor: true, wave: true, drag_sway: false }]]);
    const file = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(file.drag_inertia, false);
    assert.deepEqual(file.action_switches, { si: { look_cursor: true, wave: true }, cedar: { wave: false, drag_sway: false },
      ember: { drag_sway: false }, lifeng: { drag_sway: false } });
    // Turning one on writes no table for a character without one: si's went only to the fake renderer.
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...file, action_switches: {} }));
    assert.deepEqual(await call('settings.save', { 'beh.mouse': false }), { ok: true, value: { restart: 'none', notApplied: [] } });
    assert.deepEqual(await call('settings.save', { 'beh.mouse': true }), { ok: true, value: { restart: 'none', notApplied: [] } });
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).action_switches,
      { cedar: { look_cursor: true }, ember: { look_cursor: true }, lifeng: { look_cursor: true } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings.read offers 半身 when the connected renderer and the link both list camera_bust', async () => {
  const statuses = async (avatar: AvatarHost | null) => {
    const read = await handle('main', page0, { op: 'settings.read', args: [] }, registry({ ...context(tmpdir()), avatar }), new PageSession(() => {}));
    assert.ok(read.ok);
    return (read.value as { statuses: Record<string, string> }).statuses;
  };
  const renderer = (capabilities: string[], companion = [...CAMERA_OFFERS]) =>
    ({ hello: { v: 1, type: 'hello', role: 'avatar', pid: 1, protocol: 1, capabilities }, companionCapabilities: companion }) as unknown as AvatarHost;
  assert.equal((await statuses(renderer(['actions', 'camera_bust'])))['beh.framing'], undefined);
  assert.equal((await statuses(renderer(['actions', 'camera_bust'], ['camera_free'])))['beh.framing'], '当前版本角色暂不支持半身固定模式');
  assert.equal((await statuses(renderer(['actions'])))['beh.framing'], '当前版本角色暂不支持半身固定模式');
  assert.equal((await statuses(null))['beh.framing'], '当前版本角色暂不支持半身固定模式');
  assert.equal((await statuses(null))['beh.stay'], undefined);
});

test('settings.wipeLocalData empties the web log and keeps config.json', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wipe-'));
  try {
    writeFileSync(join(dir, 'config.json'), '{"mute":true}');
    mkdirSync(join(dir, 'pasted'));
    writeFileSync(join(dir, 'pasted', 'private.png'), Buffer.from([1]));
    mkdirSync(join(dir, 'logs'));
    writeFileSync(join(dir, 'logs', 'ui.log'), 'error\n');
    writeFileSync(join(dir, 'logs', 'ui.log.1'), 'older\n');
    const agentd = { json: async () => ({ status: 200, body: { deleted: {} } }) } as unknown as OpsContext['agentd'];
    const r = await handle('main', page0, { op: 'settings.wipeLocalData', args: [] }, registry({ ...context(dir), agentd }), new PageSession(() => {}));
    assert.deepEqual(r, { ok: true, value: null });
    assert.equal(existsSync(join(dir, 'pasted', 'private.png')), false);
    assert.deepEqual([readFileSync(join(dir, 'logs', 'ui.log'), 'utf8'), readFileSync(join(dir, 'logs', 'ui.log.1'), 'utf8')], ['', '']);
    assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), '{"mute":true}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A supervisor in `kind` whose whileStopped and resetLocalData record into `calls`; the reset answers `reply`. ui.log's
 *  size is recorded as agentd starts again. */
function wipeSupervisor(dir: string, kind: string, calls: string[], reply = { status: 0, last: '{"deleted":{"facts":2,"events":1},"logs":["capture.jsonl"],"removed_corrupt":["agentd.sqlite"],"rows":{}}', stderr: '' }): OpsContext['supervisor'] {
  return {
    state: () => ({ kind }) as ReturnType<NonNullable<OpsContext['supervisor']>['state']>, pid: () => undefined, restartSoon: () => {}, restart: () => calls.push('restart'), avatar: () => ({ kind: 'stopped' }),
    whileStopped: async <T,>(work: () => Promise<T>) => {
      calls.push('stop');
      try {
        return await work();
      } finally {
        calls.push(`start ui.log=${statSync(join(dir, 'logs', 'ui.log')).size}`);
      }
    },
    resetLocalData: async () => {
      calls.push('reset');
      return reply;
    },
  };
}

const wipeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'wipe-offline-'));
  writeFileSync(join(dir, 'config.json'), '{}');
  mkdirSync(join(dir, 'logs'));
  writeFileSync(join(dir, 'logs', 'ui.log'), 'error\n');
  return dir;
};

const recordingAgentd = (calls: string[], status = 200) => ({ json: async (method: string, path: string) => {
  calls.push(`${method} ${path}`);
  return { status, body: status === 200 ? { deleted: {} } : { error: 'agentd_busy' } };
} }) as unknown as OpsContext['agentd'];

test('settings.wipeLocalData with agentd failed holds it stopped, runs its offline reset, clears the local logs, then starts it', async () => {
  const dir = wipeDir(), calls: string[] = [], logged: string[] = [];
  try {
    const ctx = { ...context(dir), agentd: recordingAgentd(calls), supervisor: wipeSupervisor(dir, 'failed', calls), log: (l: string) => logged.push(l) };
    const r = await handle('main', page0, { op: 'settings.wipeLocalData', args: [] }, registry(ctx), new PageSession(() => {}));
    assert.deepEqual(r, { ok: true, value: null });
    assert.deepEqual(calls, ['stop', 'reset', 'start ui.log=0']);
    assert.deepEqual(logged, ['settings wipe local data: agentd offline rows=3 logs=1 removed_corrupt=agentd.sqlite local files=1']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings.wipeLocalData whose offline reset fails keeps the local logs, answers agentd\'s error and still starts agentd', async () => {
  const dir = wipeDir(), calls: string[] = [];
  try {
    const supervisor = wipeSupervisor(dir, 'backoff', calls, { status: 1, last: '{"error":"reset_schema_unclassified"}', stderr: '' });
    const r = await handle('main', page0, { op: 'settings.wipeLocalData', args: [] }, registry({ ...context(dir), supervisor }), new PageSession(() => {}));
    assert.deepEqual(r, { ok: false, error: { code: 'reset_schema_unclassified', detail: 'agentd --reset-local-data status 1' } });
    assert.deepEqual(calls, ['stop', 'reset', 'start ui.log=6']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings.wipeLocalData while agentd runs, or another process holds its port, goes through POST /reset only', async () => {
  for (const kind of ['running', 'portInUse']) {
    const dir = wipeDir(), calls: string[] = [];
    try {
      const ctx = { ...context(dir), agentd: recordingAgentd(calls), supervisor: wipeSupervisor(dir, kind, calls) };
      const r = await handle('main', page0, { op: 'settings.wipeLocalData', args: [] }, registry(ctx), new PageSession(() => {}));
      assert.deepEqual(r, { ok: true, value: null }, kind);
      assert.deepEqual(calls, ['POST /reset'], kind);
      assert.equal(readFileSync(join(dir, 'logs', 'ui.log'), 'utf8'), '', kind);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('services.save asks before a new start script, and a no writes nothing; an unchanged or cleared script is not asked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ensure-'));
  try {
    writeFileSync(join(dir, 'config.json'), '{}');
    const asked: string[] = [];
    let answer = false;
    const ops = registry({ ...context(dir), confirm: async (text: string) => { asked.push(text); return answer; } });
    const call = (op: string, ...args: unknown[]) => handle('main', page0, { op, args }, ops, new PageSession(() => {}));
    const ssh = { mode: 'ssh', url: 'http://127.0.0.1:9880', ssh_host: 'gpu-box', start_script: '/opt/tts/ensure.sh' };
    assert.deepEqual(await call('services.save', 'tts', ssh), { ok: true, value: { ok: false, error: 'declined' } });
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, /\/opt\/tts\/ensure\.sh .*gpu-box/);
    assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), '{}');
    answer = true;
    assert.deepEqual(await call('services.save', 'tts', ssh), { ok: true, value: { ok: true } });
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).services.tts.start_script, '/opt/tts/ensure.sh');
    asked.length = 0;
    assert.deepEqual(await call('services.save', 'tts', ssh), { ok: true, value: { ok: true } });
    assert.deepEqual(await call('services.save', 'tts', { ...ssh, start_script: '' }), { ok: true, value: { ok: true } });
    assert.deepEqual(asked, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('services.save asks before a new local command or cwd, and a no writes nothing and starts nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'local-'));
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ services: { llm: { mode: 'off', command: ['/bin/sh', '-c', 'x'] } } }));
    const asked: string[] = [], saved: string[] = [];
    let answer = false;
    const ops = registry({ ...context(dir), confirm: async (text: string) => { asked.push(text); return answer; },
      services: { view: () => ({ mode: 'off', state: null, pid: null, detail: null, reachable: null }), start: async () => ({ ok: true, line: null }),
        stop: async () => ({ ok: true, line: null }), restart: async () => ({ ok: true, line: null }), saved: (id) => { saved.push(id); } } });
    const call = (op: string, ...args: unknown[]) => handle('main', page0, { op, args }, ops, new PageSession(() => {}));
    const local = { mode: 'local', url: 'http://127.0.0.1:11434/v1', command: ['/bin/sh', '-c', 'x'], cwd: '/srv' };
    const before = readFileSync(join(dir, 'config.json'), 'utf8');
    assert.deepEqual(await call('services.save', 'llm', local), { ok: true, value: { ok: false, error: 'declined' } }, 'off to local');
    assert.match(asked[0]!, /\/bin\/sh -c x.*\/srv/);
    assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), before);
    assert.deepEqual(saved, []);
    answer = true;
    assert.deepEqual(await call('services.save', 'llm', local), { ok: true, value: { ok: true } });
    asked.length = 0;
    answer = false;
    assert.deepEqual(await call('services.save', 'llm', local), { ok: true, value: { ok: true } }, 'unchanged');
    assert.deepEqual(asked, []);
    assert.deepEqual(await call('services.save', 'llm', { ...local, command: ['/bin/sh', '-c', 'y'] }), { ok: true, value: { ok: false, error: 'declined' } });
    assert.deepEqual(await call('services.save', 'llm', { ...local, cwd: '/tmp' }), { ok: true, value: { ok: false, error: 'declined' } });
    assert.equal(asked.length, 2);
    assert.deepEqual(saved, ['llm', 'llm']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('config.json is written with its keys sorted at every level, a two-space indent, no final newline and owner-only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'config-'));
  try {
    const path = join(dir, 'config.json');
    writeFileSync(path, '{}');
    writeObject(path, { mute: true, characters: [{ name: '示例甲', id: 'aster' }], agentd_port: 48999, services: { tts: { url: 'u', mode: 'url' } } });
    assert.equal(readFileSync(path, 'utf8'), [
      '{', '  "agentd_port": 48999,', '  "characters": [', '    {', '      "id": "aster",', '      "name": "示例甲"', '    }', '  ],',
      '  "mute": true,', '  "services": {', '    "tts": {', '      "mode": "url",', '      "url": "u"', '    }', '  }', '}',
    ].join('\n'));
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a TTS token set aside goes back when config.json cannot take the new address', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'services-'));
  try {
    const token = join(dir, 'tts-token.ref'), path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ services: { tts: { mode: 'url', url: 'http://127.0.0.1:19888' } } }));
    writeFileSync(token, 'reference\n', { mode: 0o600 });
    // The temporary file config.json is written through cannot be made.
    mkdirSync(`${path}.${process.pid}.tmp`);
    const ops = registry(context(dir));
    const reply = await handle('main', page0, { op: 'services.save', args: ['tts', { mode: 'url', url: 'https://gpu-box:19888' }] }, ops, new PageSession(() => {}));
    assert.ok(reply.ok);
    assert.equal((reply.value as { error: string }).error, 'write_failed');
    assert.ok(existsSync(token), 'config.json still names the old service');
    assert.ok(!existsSync(join(dir, 'tts-token.revoked')));
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).services.tts.url, 'http://127.0.0.1:19888');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a save of an agentd setting tells agentd config.json changed, with the display language, and needs no restart; a 409 is not applied', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-'));
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ interaction_preset: 'loud' }));
    const got: unknown[] = [];
    let status = 200;
    const agentd = { request: async (method: string, path: string, json: unknown) => {
      got.push([method, path, json, JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).mute]);
      return { status, body: Buffer.from('{}') };
    } } as unknown as OpsContext['agentd'];
    const ops = registry({ ...context(dir), agentd, uiLanguage: () => 'ja' }), page = new PageSession(() => {});
    const call = (op: string, ...args: unknown[]) => handle('main', page0, { op, args }, ops, page);
    assert.deepEqual(await call('settings.save', { mute: true }), { ok: true, value: { restart: 'none', notApplied: [] } });
    assert.deepEqual(got, [['POST', '/settings/changed', { ui_language: 'ja' }, true]], 'sent once config.json holds the change');
    status = 409;
    assert.deepEqual(await call('settings.save', { mute: false, voice_volume: 0.5 }),
      { ok: true, value: { restart: 'none', notApplied: ['mute', 'voice_volume'] } });
    assert.deepEqual(await call('settings.save', { 'plugins.daily_brief': true }), { ok: true, value: { restart: 'backend', notApplied: [] } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a save of 开机启动 without an agentd client still sets the login item, and one the system refuses is not applied', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'login-'));
  try {
    writeFileSync(join(dir, 'config.json'), '{}');
    let on = false, takes = true;
    const sets: boolean[] = [];
    const loginItem = { enabled: () => on, set: (v: boolean) => { sets.push(v); if (takes) on = v; } };
    const ops = registry({ ...context(dir), loginItem }), page = new PageSession(() => {});
    const call = (op: string, ...args: unknown[]) => handle('main', page0, { op, args }, ops, page);
    assert.deepEqual(await call('settings.save', { login: true }), { ok: true, value: { restart: 'none', notApplied: [] } });
    assert.equal(on, true);
    takes = false;
    assert.deepEqual(await call('settings.save', { login: false }), { ok: true, value: { restart: 'none', notApplied: ['login'] } });
    assert.deepEqual(sets, [true, false]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a save whose effect throws fails alone: the next save still writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-'));
  try {
    writeFileSync(join(dir, 'config.json'), '{}');
    const saved = { fps: () => {}, hotkey: () => {}, touch: () => { throw new Error('touch port broke'); } };
    const ops = registry({ ...context(dir), saved }), page = new PageSession(() => {});
    const call = (op: string, ...args: unknown[]) => handle('main', page0, { op, args }, ops, page);
    assert.equal((await call('settings.save', { 'beh.pat': false })).ok, false);
    assert.deepEqual(await call('settings.save', { mute: true }), { ok: true, value: { restart: 'none', notApplied: [] } });
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).mute, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reloadAvatar takes a new hello as her return even when the old one never read as gone', async () => {
  const hello = () => ({ v: 1, type: 'hello', role: 'avatar', pid: 1, protocol: 1, capabilities: ['actions'] });
  const link: { hello: unknown } = { hello: hello() };
  // The new renderer's connection replaces the old one within one poll.
  const supervisor = { restartAvatar: () => { setTimeout(() => { link.hello = hello(); }, 10); } };
  const back = reloadAvatar({ supervisor, log: () => {} }, link as unknown as AvatarHost).then(() => 'back');
  assert.equal(await Promise.race([back, new Promise((r) => setTimeout(r, 2000, 'still waiting'))]), 'back');
});

test('the guide still answers when config.json is unreadable: not done, on step 1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guide-'));
  try {
    writeFileSync(join(dir, 'config.json'), '{ not json');
    const ops = registry({ ...context(dir), surface: 'onboarding' });
    const r = await handle('onboarding', page0, { op: 'onboarding.state', args: [] }, ops, new PageSession(() => {}));
    assert.ok(r.ok, JSON.stringify(r));
    assert.deepEqual([(r.value as { done: boolean }).done, (r.value as { step: number }).step], [false, 1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop.onState hotkeys: each hot key row by web id as the page shows it, defaults included, a broken name left out', () => {
  assert.deepEqual(desktopHotkeys({ hotkey_quick_input: 'ctrl+alt+k', hotkey_look: 'bogus+' }),
    { hk_ptt: '右⌥', hk_quick: '⌃⌥K', hk_hide: '⌃⌥H', hk_pass: '⌃⌥P', hk_wheel: '⌃⌥R' });
  assert.deepEqual(desktopHotkeys({ hotkey_quick_input: 'command+shift+k', hotkey_look: 'bogus+' }, 'windows'),
    { hk_ptt: '右Ctrl', hk_quick: 'Shift+Win+K', hk_hide: 'Ctrl+Alt+H', hk_pass: 'Ctrl+Alt+P', hk_wheel: 'Ctrl+Alt+R' });
  assert.equal(desktopHotkeys({ voice_hotkey: 'right_option' }, 'windows').hk_ptt, '右Alt');
});

test('hot key statuses and refusals name Ctrl, Alt and Win on Windows and keep the macOS caps on macOS', () => {
  const refused = { hotkey_click_through: 'control+option+p' };
  const status = (platform: 'mac' | 'windows') =>
    (snapshot(refused, null, true, platform, refused) as { statuses: Record<string, string> }).statuses.hk_pass;
  assert.equal(status('mac'), '快捷键「⌃⌥P」未能注册，可能已被其他应用占用，请更换');
  assert.equal(status('windows'), '快捷键「Ctrl+Alt+P」未能注册，可能已被其他应用占用，请更换');
  const refusal = (id: string, combo: string, platform: 'mac' | 'windows') => {
    try {
      parseChanges({ [id]: combo }, () => {}, platform);
    } catch (e) {
      return (e as Error).message;
    }
    return null;
  };
  assert.equal(refusal('hk_ptt', '⇧K', 'mac'), '「按住语音输入」不可设为 ⇧K：须使用包含 ⌃、⌥ 或 ⌘ 的组合键，或 F1–F12，或右 ⌥');
  assert.equal(refusal('hk_ptt', '⇧K', 'windows'), '「按住语音输入」不可设为 Shift+K：须使用包含 Ctrl、Alt 或 Win 的组合键，或 F1–F12，或右 Ctrl、右 Alt');
  assert.equal(refusal('hk_quick', '⌘⌘K', 'windows'), '「打开快速输入」不可设为 Win+Win+K：须使用包含 Ctrl、Alt 或 Win 的组合键，或 F1–F12');
});

test('app.look answers; without a look, offline 屏幕识读不可用（配置出错）', async () => {
  const look = async (result: OpsContext['look']) => handle('main', page0, { op: 'app.look', args: [] },
    registry({ ...context(tmpdir()), surface: 'main', look: result }), new PageSession(() => {}));
  assert.deepEqual(await look(async () => ({ kind: 'requested', requestId: 'look-1' })), { ok: true, value: { requestId: 'look-1' } });
  assert.deepEqual(await look(async () => ({ kind: 'blocked', reason: 'paused' })), { ok: false, error: { code: 'blocked', detail: 'paused' } });
  assert.deepEqual(await look(async () => ({ kind: 'rejected', status: 503, error: 'busy' })),
    { ok: false, error: { code: 'failed', detail: 'POST /look status 503 busy' } });
  assert.deepEqual(await look(async () => ({ kind: 'failed' })), { ok: false, error: { code: 'offline', detail: '' } });
  assert.deepEqual(await look(null), { ok: false, error: { code: 'offline', detail: '屏幕识读不可用（配置异常）' } });
});

test('open.artifact allows expanded artifact extensions and symlinked parent directories while still rejecting trailing symlinks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'artifact-'));
  try {
    const realParent = join(dir, 'real');
    mkdirSync(realParent);
    const opened: string[] = [];
    const ops = registry({ ...context(dir), shell: { openExternal: async () => {}, openPath: async (p) => { opened.push(p); return ''; }, showItemInFolder: () => {} } });
    const page = new PageSession(() => {});
    for (const ext of ['.md', '.txt', '.csv', '.json', '.pdf', '.html', '.png', '.jpg', '.svg', '.log', '.yaml', '.yml']) {
      const f = join(realParent, `doc${ext}`);
      writeFileSync(f, 'x');
      assert.deepEqual(await handle('main', page0, { op: 'open.artifact', args: [f] }, ops, page), { ok: true, value: null }, ext);
    }
    if (process.platform !== 'win32') {
      const linkParent = join(dir, 'link-dir');
      symlinkSync(realParent, linkParent);
      assert.deepEqual(await handle('main', page0, { op: 'open.artifact', args: [join(linkParent, 'doc.pdf')] }, ops, page), { ok: true, value: null });
      const trailingLink = join(realParent, 'alias.md');
      symlinkSync(join(realParent, 'doc.md'), trailingLink);
      const denied = await handle('main', page0, { op: 'open.artifact', args: [trailingLink] }, ops, page);
      assert.equal(denied.ok, false);
    }
    assert.ok(opened.length >= 12);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agentd.request preserves picked handle and pasted file on 4xx/5xx errors so the user can retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'retry-handle-'));
  try {
    let status = 500, discarded = 0;
    const agentd = {
      request: async () => ({ status, body: Buffer.from('{"error":"busy"}') }),
    } as unknown as OpsContext['agentd'];
    const ops = registry({ ...context(dir), agentd }), page = new PageSession(() => {});
    const handleId = 'picked-1';
    page.picked.set(handleId, { purpose: 'session_cwd', path: '/picked/pasted.png', discard: () => { discarded += 1; } });
    const send = () => handle('main', page0, { op: 'agentd.request', args: ['POST', '/sessions', { cwd: { handle: handleId } }] }, ops, page);
    const first = await send() as { ok: true; value: { status: number } };
    assert.equal(first.value.status, 500);
    assert.equal(discarded, 0);
    assert.ok(page.picked.has(handleId), 'handle kept on 500');
    status = 201;
    const second = await send() as { ok: true; value: { status: number } };
    assert.equal(second.value.status, 201);
    assert.ok(!page.picked.has(handleId), 'handle consumed on 2xx');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the settings page restarts agentd once, 2 s after the last save of a row the backend takes at start, and not for other rows', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = mkdtempSync(join(tmpdir(), 'ops-'));
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ plugins: { light_ai: false } }));
    let restarts = 0;
    const main = registry(context(dir, { surface: 'main',
      supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, ...coalescedRestart(() => { restarts += 1; }), avatar: () => ({ kind: 'stopped' }) } }));
    assert.deepEqual(await callOp(main, 'settings.save', [{ 'plugins.computer_use': true }], undefined, 'main'),
      { ok: true, value: { restart: 'backend', notApplied: [] } });
    t.mock.timers.tick(1500);
    assert.deepEqual(await callOp(main, 'settings.save', [{ 'plugins.light_ai': true }], undefined, 'main'),
      { ok: true, value: { restart: 'backend', notApplied: [] } });
    t.mock.timers.tick(1999);
    assert.equal(restarts, 0, 'a save within 2 s of the last one waits for it');
    t.mock.timers.tick(1);
    assert.equal(restarts, 1);
    assert.deepEqual(await callOp(main, 'settings.save', [{ mute: true }], undefined, 'main'), { ok: true, value: { restart: 'none', notApplied: [] } });
    t.mock.timers.tick(2000);
    assert.equal(restarts, 1, 'a row agentd reads live needs no restart');
    await callOp(main, 'settings.save', [{ 'plugins.computer_use': false }], undefined, 'main');
    assert.deepEqual(await callOp(main, 'supervisor.restart', ['agentd'], undefined, 'main'), { ok: true, value: null });
    t.mock.timers.tick(2000);
    assert.equal(restarts, 2, '立即重启后台 drops the restart a save started');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a save from the main window tells the other windows once, and a save that changes nothing tells no one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-'));
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({}));
    const told: string[][] = [];
    const main = registry(context(dir, { surface: 'main', settingsChanged: (keys) => { told.push(keys); } }));
    assert.deepEqual(await callOp(main, 'settings.save', [{ mute: true }], undefined, 'main'), { ok: true, value: { restart: 'none', notApplied: [] } });
    assert.deepEqual(await callOp(main, 'settings.save', [{ mute: true }], undefined, 'main'), { ok: true, value: { restart: 'none', notApplied: [] } });
    assert.deepEqual(told, [['mute']]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app.action quit quits the app through its port', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-'));
  try {
    let quits = 0;
    const ops = registry(context(dir, { surface: 'main', quit: () => { quits += 1; } }));
    assert.deepEqual(await callOp(ops, 'app.action', ['quit'], undefined, 'main'), { ok: true, value: null });
    assert.equal(quits, 1);
    assert.deepEqual(await callOp(registry(context(dir, { surface: 'main' })), 'app.action', ['quit'], undefined, 'main'),
      { ok: false, error: { code: 'not_implemented', detail: 'quit' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app.action adjust_camera opens the camera overlay through its port', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-'));
  try {
    let opened = 0;
    const ops = registry(context(dir, { surface: 'main', adjustCamera: () => { opened += 1; return true; } }));
    assert.deepEqual(await callOp(ops, 'app.action', ['adjust_camera'], undefined, 'main'), { ok: true, value: null });
    assert.equal(opened, 1);
    assert.deepEqual(await callOp(registry(context(dir, { surface: 'main', adjustCamera: () => false })), 'app.action', ['adjust_camera'], undefined, 'main'),
      { ok: false, error: { code: 'failed', detail: '角色未显示或当前角色不支持调整镜头' } });
    assert.deepEqual(await callOp(registry(context(dir, { surface: 'main' })), 'app.action', ['adjust_camera'], undefined, 'main'),
      { ok: false, error: { code: 'not_implemented', detail: 'adjust_camera' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app.action check_updates runs 检查更新 through its port; it fails where this run checks for no updates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-'));
  try {
    let checks = 0;
    const ops = registry(context(dir, { surface: 'main', checkUpdates: () => { checks += 1; } }));
    assert.deepEqual(await callOp(ops, 'app.action', ['check_updates'], undefined, 'main'), { ok: true, value: null });
    assert.equal(checks, 1);
    assert.deepEqual(await callOp(registry(context(dir, { surface: 'main' })), 'app.action', ['check_updates'], undefined, 'main'),
      { ok: false, error: { code: 'not_implemented', detail: 'check_updates' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app.action open_onboarding opens the guide through its port', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-'));
  try {
    let opened = 0;
    const ops = registry(context(dir, { surface: 'main', openOnboarding: () => { opened += 1; } }));
    assert.deepEqual(await callOp(ops, 'app.action', ['open_onboarding'], undefined, 'main'), { ok: true, value: null });
    assert.equal(opened, 1);
    assert.deepEqual(await callOp(registry(context(dir, { surface: 'main' })), 'app.action', ['open_onboarding'], undefined, 'main'),
      { ok: false, error: { code: 'not_implemented', detail: 'open_onboarding' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app.openQuickInput opens the desktop 快速输入; without config it fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-'));
  try {
    let opened = 0;
    const ops = registry(context(dir, { surface: 'main', openQuickInput: () => { opened += 1; } }));
    assert.deepEqual(await callOp(ops, 'app.openQuickInput', [], undefined, 'main'), { ok: true, value: null });
    assert.equal(opened, 1);
    assert.deepEqual(await callOp(registry(context(dir, { surface: 'main', openQuickInput: null })), 'app.openQuickInput', [], undefined, 'main'),
      { ok: false, error: { code: 'failed', detail: '快速输入不可用（配置异常）' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app.info carries the build commit the shell read; without it empty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-'));
  try {
    const info = async (app: OpsContext['app']) => {
      const r = await callOp(registry(context(dir, { surface: 'main', app })), 'app.info', [], undefined, 'main');
      return (r as { ok: true; value: Record<string, unknown> }).value.buildGit;
    };
    assert.equal(await info({ version: '0', os: 'test', buildGit: 'abc1234' }), 'abc1234');
    assert.equal(await info({ version: '0', os: 'test' }), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app.info gives the hook installer\'s dry run and install steps when the shell has the command', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-'));
  try {
    const steps = async (library: OpsContext['library']) => {
      const r = await callOp(registry(context(dir, { surface: 'main', library })), 'app.info', [], undefined, 'main');
      return (r as { ok: true; value: Record<string, unknown> }).value.hookInstallSteps;
    };
    const cmd = "'/py' '/agentd/tools/install_hooks.py' --hook-script '/s/bin/agentic-complex-hook'";
    assert.deepEqual(await steps({ catalog: null, launched: '', characterName: '', hookCommand: cmd,
      runTool: async () => ({ last: '', status: 0, stderr: '' }), rosterChanged: () => {} }), [
      { label: '预览将修改的项', command: `${cmd} --dry-run`, terminal: true },
      { label: '确认并执行安装', command: cmd, terminal: true },
    ]);
    assert.deepEqual(await steps(null), [], 'config.json did not load');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app.info reads the dev deployment\'s dev-receipt.json at each call; one without its four fields is none', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-'));
  try {
    const dev = join(dir, 'current');
    mkdirSync(dev);
    const info = async () => {
      const r = await callOp(registry(context(dir, { surface: 'main', config: { path: join(dir, 'config.json'), supportDir: dir, devResources: dev } })),
        'app.info', [], undefined, 'main');
      const v = (r as { ok: true; value: Record<string, unknown> }).value;
      return [v.source, v.devCommit, v.devDirty, v.devUiHash, v.devAgentdHash];
    };
    assert.deepEqual(await info(), ['dev', '', false, '', ''], 'no receipt yet');
    writeFileSync(join(dev, 'dev-receipt.json'), JSON.stringify({ commit: 'abc', dirty: true, ui_sha256: 'u', agentd_sha256: 'a', part: 'web' }));
    assert.deepEqual(await info(), ['dev', 'abc', true, 'u', 'a']);
    writeFileSync(join(dev, 'dev-receipt.json'), JSON.stringify({ commit: 'abc', dirty: true, ui_sha256: 'u' }));
    assert.deepEqual(await info(), ['dev', '', false, '', ''], 'agentd_sha256 missing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('复制诊断 works while config.json does not load, from the logs the launch error went to', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-'));
  try {
    writeFileSync(join(dir, 'config.json'), '{');
    mkdirSync(join(dir, 'logs'));
    writeFileSync(join(dir, 'logs', 'companion.log'), 'CONFIG_ERROR config.json unreadable: JSON 无效\n');
    let copied = '';
    const ops = registry(context(dir, { surface: 'main', config: { path: join(dir, 'config.json'), supportDir: null, devResources: null },
      clipboard: { writeText: (text) => { copied = text; } } }));
    assert.deepEqual(await callOp(ops, 'app.action', ['copy_diagnostics'], undefined, 'main'), { ok: true, value: null });
    assert.equal(copied.split('\n').at(-1), '错误行数：companion.log 1，agentd.log 0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the build number is the packaged app\'s Info.plist CFBundleVersion, else ?', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-'));
  try {
    assert.equal(bundleBuild(null, () => {}), '?', 'not packaged');
    assert.equal(bundleBuild(dir, () => {}), '?', 'no Info.plist');
    writeFileSync(join(dir, 'Info.plist'), '<?xml version="1.0"?>\n<plist version="1.0"><dict><key>CFBundleName</key><string>A</string></dict></plist>');
    assert.equal(bundleBuild(dir, () => {}), '?', 'no CFBundleVersion');
    writeFileSync(join(dir, 'Info.plist'), '<?xml version="1.0"?>\n<plist version="1.0">\n<dict>\n\t<key>CFBundleVersion</key>\n\t<string>20261120.141852</string>\n</dict>\n</plist>');
    assert.equal(bundleBuild(dir, () => {}), '20261120.141852');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('复制诊断 lists the renderer\'s real state beside agentd\'s', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-'));
  try {
    mkdirSync(join(dir, 'logs'));
    let copied = '';
    const ops = registry(context(dir, {
      surface: 'main', clipboard: { writeText: (text) => { copied = text; } },
      supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, restartSoon: () => {}, restart: () => {}, avatar: () => ({ kind: 'failed', reason: 'exit 3' }) },
    }));
    assert.ok((await callOp(ops, 'app.action', ['copy_diagnostics'], undefined, 'main')).ok);
    assert.deepEqual(copied.split('\n').slice(3, 7), ['子进程', 'agentd: running', 'avatar: failed(?)', '']);
    assert.equal(copied.split('\n')[0], 'Agentic Complex 0 (?)');
    const view = (id: string): ServiceView => (id === 'tts' ? { mode: 'ssh', state: { kind: 'external' }, pid: null, detail: null, reachable: null }
      : { mode: 'url', state: null, pid: null, detail: null, reachable: null });
    const tunneled = registry(context(dir, {
      surface: 'main', clipboard: { writeText: (text) => { copied = text; } },
      supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, restartSoon: () => {}, restart: () => {}, avatar: () => ({ kind: 'running' }) },
      services: { view, start: async () => ({ ok: true, line: null }), stop: async () => ({ ok: true, line: null }),
        restart: async () => ({ ok: true, line: null }), saved: () => {} },
    }));
    assert.ok((await callOp(tunneled, 'app.action', ['copy_diagnostics'], undefined, 'main')).ok);
    assert.deepEqual(copied.split('\n').slice(6, 8), ['tts: external', '']);
    const built = registry(context(dir, { surface: 'main', clipboard: { writeText: (text) => { copied = text; } }, app: { version: '1.2', os: 'test', build: '77' } }));
    assert.ok((await callOp(built, 'app.action', ['copy_diagnostics'], undefined, 'main')).ok);
    assert.equal(copied.split('\n')[0], 'Agentic Complex 1.2 (77)');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
