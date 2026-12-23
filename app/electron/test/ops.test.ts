import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { handle } from '../src/common/bridge.ts';
import { type EventFeed, FeedSource } from '../src/common/feed.ts';
import { type Cancel, PageSession, type StreamEvent } from '../src/common/page.ts';
import { checkRequest, HandleRequired, isExportPath, RouteTable, swapHandles } from '../src/common/routes.ts';
import { behaviorSwitches, current, planSave, ROWS, schema, settingValues, snapshot } from '../src/common/settings.ts';
import { QUALITY_ROWS } from '../../../protocol/settings/quality.mts';
import { uiLanguage } from '../../../protocol/i18n/language.mts';
import { appearanceOf } from '../src/common/appearance.ts';
import { touchSettings } from '../src/common/c3.ts';
import { liveRenderPayload } from '../src/common/camera-model.ts';
import { sendLiveRender } from '../src/main/renderer/saved.ts';
import type { HandedItem } from '../src/common/stack-cards.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { AgentdClient, NotSentError, TimedOutError } from '../src/main/agentd/client.ts';
import { DropHandover } from '../src/main/handover/drop.ts';
import { adoptPasted, dropOldPasted, PASTED_KEEP_MS } from '../src/main/ops/adopt.ts';
import { approvalDialogs } from '../src/main/ops/agentd.ts';
import { bundleBuild } from '../src/main/ops/app.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';
import { configStore } from '../src/main/config-store.ts';
import { localPath, shellPlatform } from '../src/main/platform/index.ts';
import { opsContext } from './ops-context.ts';
import { until } from './wait.ts';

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
  const packages = new Map([['h5', { purpose: 'plugin_package', path: '/downloads/a.acplugin' }], ['h6', { purpose: 'plugin_folder', path: '/src/plugin' }], ...files]);
  assert.deepEqual(swapHandles('POST', '/plugins/install', { path: { handle: 'h5' } }, packages).body, { path: '/downloads/a.acplugin' });
  assert.deepEqual(swapHandles('POST', '/plugins/install', { path: { handle: 'h6' } }, packages).body, { path: '/src/plugin' });
  for (const path of ['/downloads/a.acplugin', { handle: 'h3' }]) {
    assert.throws(() => swapHandles('POST', '/plugins/install', { path }, packages), HandleRequired);
  }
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
  assert.equal(code('POST', '/plugins/install#/actions/x'), 'invalid_path', 'would POST /plugins/install');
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

/** Pickers answer /picked/file and /picked; saves go through. */
const context = (dir: string, extra: Partial<OpsContext> = {}): OpsContext => opsContext(dir,
  { dialog: { pickFile: async () => '/picked/file', pickFolder: async () => '/picked', saveFile: async () => true }, ...extra });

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
    const info = await handle('main', page0, { op: 'app.info', args: [] }, ops, new PageSession(() => {}));
    assert.equal(info.ok && (info.value as { build: string }).build, '77');
    assert.equal(bundleBuild(null, () => {}, 'mac'), '', 'a dev run has no build');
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

test('the shell\'s defaults stay marked through saves of other settings, and her first save of a sharing switch drops the mark', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-'));
  try {
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ settings_defaulted: true, mute: false, share_page_text: false }));
    const ops = registry(context(dir)), page = new PageSession(() => {});
    const save = (changes: Record<string, unknown>) => handle('main', page0, { op: 'settings.save', args: [changes] }, ops, page);
    const file = () => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    assert.ok((await save({ mute: true })).ok);
    assert.equal(file().mute, true);
    assert.equal(file().settings_defaulted, true);
    assert.ok((await save({ web: true })).ok);
    assert.equal(file().share_page_text, true);
    assert.equal('settings_defaulted' in file(), false);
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
    assert.deepEqual([all.motion!.url, all.llm!.command], ['http://gpu:48830', ['ollama', 'serve']]);
    for (const id of ['tts', 'tts_api', 'tts_openai', 'tts_breeze']) assert.equal(all[id]?.mode, 'off', id);
    assert.equal(all.mocap?.mode, 'app');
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
  assert.equal(current({}, null, 'mac').values.update_channel, 'stable');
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

test('a picked file answers its size in bytes, null when it cannot be read, so an empty file is not taken for an unreadable one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'files-'));
  try {
    const video = join(dir, 'clip.mp4'), empty = join(dir, 'empty.mp4');
    writeFileSync(video, Buffer.alloc(1234));
    writeFileSync(empty, '');
    const pick = async (path: string) => {
      const ops = registry(context(dir, { dialog: { pickFile: async () => path, pickFolder: async () => null, saveFile: async () => true } }));
      const picked = await handle('main', page0, { op: 'files.pickFile', args: [{ purpose: 'mocap_video' }] }, ops, new PageSession(() => {}));
      assert.ok(picked.ok);
      return picked.value as { displayName: string; size: number | null };
    };
    assert.deepEqual([(await pick(video)).displayName, (await pick(video)).size], ['clip.mp4', 1234]);
    assert.equal((await pick(empty)).size, 0);
    assert.equal((await pick(join(dir, 'gone.mp4'))).size, null);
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
        importMotion: async () => ({ ok: true, action: {} }), dance: () => true });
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
    const ids = ['tts', 'tts_api', 'tts_openai', 'tts_breeze'];
    const ref = (id: string) => join(dir, `${id}-token.ref`);
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ services: { tts: { mode: 'url', url: 'http://127.0.0.1:19888' },
      tts_api: { mode: 'url', url: 'http://127.0.0.1:9880' }, tts_openai: { mode: 'url', url: 'http://127.0.0.1:8880' },
      tts_breeze: { mode: 'url', url: 'http://127.0.0.1:8090' } } }));
    for (const id of ids) writeFileSync(ref(id), id, { mode: 0o600 });
    const ops = registry(context(dir)), page = new PageSession(() => {});
    const save = (id: string, url: string) => handle('main', page0, { op: 'services.save', args: [id, { mode: 'url', url }] }, ops, page);
    assert.deepEqual(await save('tts_api', 'http://127.0.0.1:9880/v2'), { ok: true, value: { ok: true } }, 'the same service');
    for (const [id, url] of [['tts_api', 'http://192.168.1.20:9880'], ['tts_openai', 'https://speech.example.com/v1'],
      ['tts_breeze', 'http://192.168.1.20:8090']] as const) {
      assert.deepEqual(await save(id, url), { ok: true, value: { ok: true, ttsTokenCleared: true } });
      assert.equal(existsSync(ref(id)), false);
      assert.equal(readFileSync(join(dir, `${id}-token.revoked`), 'utf8'), id);
      for (const peer of ids) if (peer !== id) assert.equal(readFileSync(ref(peer), 'utf8'), peer);
      // Each following change must also leave this service's new credential alone.
      writeFileSync(ref(id), id, { mode: 0o600 });
    }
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

test('agentd.request that agentd took but did not answer in time is timeout, not offline; a refused connection stays offline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slow-'));
  const server = fakeAgentd(() => { /* never answers */ });
  try {
    const runtime = join(dir, 'ui-runtime.json');
    const port = await listen(server);
    writeFileSync(runtime, JSON.stringify({ base_url: `http://127.0.0.1:${port}`, ui_token: 't' }));
    const ops = registry({ ...context(dir), agentd: new AgentdClient(runtime, 0.2) }), page = new PageSession(() => {});
    const send = async () => ((await handle('main', page0, { op: 'agentd.request', args: ['POST', '/schedules', { title: 't' }] }, ops, page)) as
      { ok: true; value: { status: number; error?: { code: string } } }).value;
    assert.equal((await send()).error?.code, 'timeout', 'agentd runs, its answer is late');
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    assert.equal((await send()).error?.code, 'offline', 'agentd is not running');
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

test('a decision agentd answers 428 confirm_required asks natively, then goes again confirmed; declined, nothing more goes out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'));
  try {
    const id = 'ab12', sent: Record<string, string>[] = [], asked: string[] = [];
    let yes = false, ask: Record<string, unknown> = { kind: 'dangerous', summary: 'rm -rf build' };
    const agentd = {
      request: async (_method: string, _path: string, _body: unknown, extra: Record<string, string>) => {
        sent.push(extra);
        const gated = extra['X-Surface'] !== 'main' && extra['X-Native-Confirmed'] !== '1';
        const body = gated ? { error: 'confirm_required', confirm: ask } : { ok: true };
        return { status: gated ? 428 : 200, body: Buffer.from(JSON.stringify(body)) };
      },
    } as unknown as OpsContext['agentd'];
    const post = async (surface: 'main' | 'stack', gestured = false) => {
      const ops = registry({ ...context(dir), surface, agentd, confirm: async (text) => { asked.push(text); return yes; }, gestured: () => gestured });
      return ((await handle(surface, page0, { op: 'agentd.request', args: ['POST', `/approvals/${id}/decision`, { decision: 'allow', generation: 4 }] },
        ops, new PageSession(() => {}))) as { ok: true; value: { status: number; error?: { code: string } } }).value;
    };
    assert.equal((await post('main')).status, 200);
    assert.deepEqual([sent, asked], [[{ 'X-Surface': 'main' }], []], 'the main window asks nothing');

    sent.length = 0;
    assert.equal((await post('stack')).error?.code, 'declined');
    assert.ok(asked[0]!.includes('rm -rf build'));
    assert.deepEqual(sent, [{ 'X-Surface': 'stack' }], 'declined, the decision goes out once and agentd keeps it waiting');

    sent.length = 0;
    yes = true;
    ask = { kind: 'workspace_write', summary: '修好测试' };
    assert.equal((await post('stack')).status, 200);
    assert.ok(asked[1]!.includes('修好测试'));
    assert.deepEqual(sent, [{ 'X-Surface': 'stack' }, { 'X-Surface': 'stack', 'X-Native-Confirmed': '1' }]);

    // A recent click or key on the card stands for a workspace_write confirm; a dangerous one still asks.
    sent.length = 0;
    yes = false;
    assert.equal((await post('stack', true)).status, 200);
    assert.deepEqual([sent.at(-1), asked.length], [{ 'X-Surface': 'stack', 'X-Native-Confirmed': '1' }, 2]);
    ask = { kind: 'dangerous', summary: 'rm -rf build' };
    assert.equal((await post('stack', true)).error?.code, 'declined');
    assert.equal(asked.length, 3);

    sent.length = 0;
    ask = { kind: 'unknown', summary: '' };
    assert.equal((await post('stack')).status, 428, 'a confirmation the shell cannot word is no question');
    assert.equal(asked.length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the native confirmation of a 428 closes, unconfirmed, when agentd retires or expires its approval, and is up once per approval', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'));
  try {
    for (const platform of ['mac', 'windows'] as const) {
      const sent: string[] = [];
      /** The dialogs up: each one's abort signal and the user's answer. */
      const dialogs: { signal: AbortSignal; answer: (yes: boolean) => void }[] = [];
      /** What `/feed` brings between agentd's 428 and its arrival in the shell. */
      let meanwhile: (path: string) => void = () => {};
      const agentd = {
        request: async (_method: string, path: string, _body: unknown, extra: Record<string, string>) => {
          const confirmed = extra['X-Native-Confirmed'] === '1';
          sent.push(`${path}${confirmed ? ' confirmed' : ''}`);
          if (!confirmed) meanwhile(path);
          const body = confirmed ? { ok: true } : { error: 'confirm_required', confirm: { kind: 'dangerous', summary: 'rm -rf build' } };
          return { status: confirmed ? 200 : 428, body: Buffer.from(JSON.stringify(body)) };
        },
      } as unknown as OpsContext['agentd'];
      const ops = registry({ ...context(dir), platform, surface: 'stack', agentd, confirm: (_text, signal) => new Promise<boolean>((resolve) => {
        dialogs.push({ signal: signal!, answer: resolve });
        // Worst case: a dialog closed by its signal reads as a yes; Electron's reads as the cancel button.
        signal!.addEventListener('abort', () => resolve(true));
        if (yesAtOnce) resolve(true);
      }) });
      let yesAtOnce = false;
      const post = async (path: string, body: Record<string, unknown>) =>
        ((await handle('stack', page0, { op: 'agentd.request', args: ['POST', path, body] }, ops, new PageSession(() => {}))) as
          { ok: true; value: { status: number; error?: { code: string } } }).value;
      const feed = (event: string, data: Record<string, unknown>) => approvalDialogs.receive({ event, id: null, data: JSON.stringify(data) });
      // Each approval has its own id: one that ended stays ended.
      const n = platform === 'mac' ? 1 : 2;
      const card = (id: string) => `/approvals/${id}/decision`, call = (id: string) => `/agent/interactions/${id}/answer`;
      type Event = Record<string, unknown>;
      const asks: [(id: string) => string, string[], Event, string, Event, Event, Event][] = [
        [card, ['1', '2', '3', '4'].map((k) => `ab${k}${n}`), { decision: 'allow', generation: 4 }, 'approval',
          { action: 'retired' }, { action: 'opened' }, { action: 'decided' }],
        [call, ['c', 'd', 'e', 'b'].map((k) => `${k.repeat(31)}${n}`), { answers: { q: ['allow'] } }, 'agent_interaction',
          { kind: 'approval', state: 'expired' }, { kind: 'approval', state: 'pending' }, { kind: 'approval', state: 'answered' }],
      ];
      for (const [route, [id, held, early, elsewhere], body, event, gone, open, decided] of asks) {
        const path = route(id);
        sent.length = dialogs.length = 0;
        const first = post(path, body), again = post(path, body);
        assert.ok(await until(2, () => sent.length === 2));
        assert.equal(dialogs.length, 1, `${platform} ${path}: a second approve while its dialog is up opens none`);
        assert.equal((await again).error?.code, 'declined');
        feed(event, { ...gone, request_id: 'ffff' });
        feed(event, { ...open, request_id: id });
        feed('task', { ...gone, request_id: id });
        assert.equal(dialogs[0]!.signal.aborted, false, `${platform} ${path}: another approval or another event closes nothing`);
        feed(event, { ...gone, request_id: id });
        assert.equal(dialogs[0]!.signal.aborted, true, `${platform} ${path}: taken back, its dialog closes`);
        assert.equal((await first).error?.code, 'declined');
        assert.deepEqual(sent, [path, path], `${platform} ${path}: nothing confirmed goes out`);

        // Still held, the user's yes goes out confirmed once; then the route may ask again.
        const heldPath = route(held);
        sent.length = dialogs.length = 0;
        const yes = post(heldPath, body);
        assert.ok(await until(2, () => dialogs.length === 1));
        dialogs[0]!.answer(true);
        assert.equal((await yes).status, 200);
        assert.deepEqual(sent, [heldPath, `${heldPath} confirmed`]);
        const no = post(heldPath, body);
        assert.ok(await until(2, () => dialogs.length === 2));
        dialogs[1]!.answer(false);
        assert.equal((await no).error?.code, 'declined');

        // Ended, an approval asks no more (a dialog would get a yes at once): one taken back before, one that ended before
        // its 428 arrived.
        sent.length = dialogs.length = 0;
        yesAtOnce = true;
        assert.equal((await post(path, body)).error?.code, 'declined');
        meanwhile = (p) => { if (p === route(early)) feed(event, { ...decided, request_id: early }); };
        assert.equal((await post(route(early), body)).error?.code, 'declined');
        [meanwhile, yesAtOnce] = [() => {}, false];
        assert.deepEqual([dialogs.length, sent], [0, [path, route(early)]], `${platform} ${path}: no dialog, nothing confirmed`);

        // Decided elsewhere (the main window), its dialog closes.
        const later = post(route(elsewhere), body);
        assert.ok(await until(2, () => dialogs.length === 1));
        feed(event, { ...decided, request_id: elsewhere });
        assert.equal(dialogs[0]!.signal.aborted, true, `${platform} ${path}: decided elsewhere, its dialog closes`);
        assert.equal((await later).error?.code, 'declined');
        assert.ok(!sent.includes(`${route(elsewhere)} confirmed`));
      }
    }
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

test('a saved config is private to its owner', () => {
  const windows = process.platform === 'win32';
  const icacls = (...args: string[]) => execFileSync('icacls', args, { encoding: 'utf8', timeout: 30_000 });
  const dir = mkdtempSync(join(tmpdir(), 'config-'));
  try {
    const path = join(dir, 'config.json');
    // On Windows the support dir's access list keeps config.json private: the new file takes the dir's, not the old file's.
    if (windows) icacls(dir, '/inheritance:r', '/grant:r', `${userInfo().username}:(OI)(CI)F`);
    writeFileSync(path, '{}', { mode: 0o644 });
    if (windows) icacls(path, '/grant', '*S-1-1-0:R');
    configStore.update(path, (doc) => ({ ...doc, mute: true }));
    if (windows) {
      const entries = icacls(path).match(/[^\\\r\n]+:\(.*\)/g);
      assert.deepEqual(entries, [`${userInfo().username}:(I)(F)`]);
    } else {
      assert.equal(statSync(path).mode & 0o777, 0o600);
    }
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

test('a settings or service save on a full disk answers disk_full and logs it; another write failure keeps its own answer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'full-'));
  const fs = (configStore as unknown as { fs: { writeAtomic: (path: string, text: string, mode?: number) => void } }).fs;
  const real = fs.writeAtomic;
  try {
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ mute: false }));
    const logged: string[] = [];
    const ops = registry({ ...context(dir), log: (l: string) => logged.push(l) }), page = new PageSession(() => {});
    const save = async () => ((await handle('main', page0, { op: 'settings.save', args: [{ mute: true }] }, ops, page)) as
      { ok: true; value: { error?: string } }).value.error;
    const service = async () => ((await handle('main', page0, { op: 'services.save', args: ['tts', { mode: 'url', url: 'https://gpu-box:19888' }] },
      ops, page)) as { ok: true; value: { error?: string } }).value.error;
    fs.writeAtomic = () => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); };
    assert.deepEqual([await save(), await service()], ['disk_full', 'disk_full']);
    assert.deepEqual(logged.filter((l) => l.includes('disk_full')),
      ['settings save: disk_full ENOSPC: no space left on device, write', 'services save tts: disk_full ENOSPC: no space left on device, write']);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).mute, false);
    fs.writeAtomic = () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); };
    assert.match((await save())!, /EACCES/u);
    assert.equal(await service(), 'write_failed');
  } finally {
    fs.writeAtomic = real;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A fixed-seed generator for the replayable save sequences. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What agentd takes from config.json only at a change notice or a start: agentd/daemon/switches.py `SAVED_LIVE`. */
const AGENTD_NOTICE_KEYS = [...readFileSync(new URL('../../../agent/agentd/daemon/switches.py', import.meta.url), 'utf8')
  .match(/^SAVED_LIVE = \(([^)]*)\)/m)![1]!.matchAll(/"(\w+)"/g)].map((m) => m[1]!);

test('after any save sequence each running part holds the saved value, or the save said it was not applied (8 seeds x 22 saves)', async () => {
  const qualityIds = new Set(Object.keys(QUALITY_ROWS));
  const rows = ROWS.filter((r) => r.item.control.kind !== 'hotkey' && r.item.restart !== 'backend' || r.id.startsWith('plugins.'));
  const avatarKeys = (platform: 'mac' | 'windows') => ROWS.map((r) => r.item.key)
    .filter((k) => rows.some((r) => r.item.key === k && r.item.restart === 'avatar') || (platform === 'windows' && k === 'hide_on_screen_capture'));
  const behaviorKeys = ['stay_mode', 'framing', 'sit_on_windows', 'lean_on_edges', 'allow_window_push', 'reduce_motion'];
  const idOf = (key: string) => ROWS.find((r) => r.item.key === key)!.id;
  const loginRow = rows.find((r) => r.id === 'login')!;
  const agentdRows = rows.filter((r) => [...AGENTD_NOTICE_KEYS, 'ui_language', ...behaviorKeys, 'state_affects_behavior'].includes(r.item.key));
  assert.ok(AGENTD_NOTICE_KEYS.includes('mute') && AGENTD_NOTICE_KEYS.length > 5, `SAVED_LIVE read as ${AGENTD_NOTICE_KEYS}`);
  const SEEDS = 8, STEPS = 22, ALONE = STEPS - Math.floor(STEPS / 3);
  // Two steps in three, across all seeds, change every row once alone, in this fixed order.
  const order = ((r) => rows.map((row) => [r(), row] as const).sort((a, b) => a[0] - b[0]).map(([, row]) => row))(mulberry32(1));
  assert.ok(SEEDS * ALONE >= order.length);
  // Saves the system refused 开机启动 for, and saves whose new set_render the renderer rejected.
  let loginRefused = 0, renderRejected = 0;
  // Saves agentd refused that changed state_affects_behavior, a key the change notice carries, or a behavior switch.
  let stateFailed = 0, noticeFailed = 0, switchesFailed = 0;
  for (let seed = 0; seed < SEEDS; seed += 1) {
    const rand = mulberry32(seed), pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
    /** A value `row` takes, other than `not`. */
    const valueFor = (row: (typeof rows)[number], not?: unknown): unknown => {
      const c = row.item.control;
      for (;;) {
        const v = c.kind === 'toggle' ? rand() < 0.5 : c.kind === 'choice' || c.kind === 'dropdown' ? pick(c.options)
          : c.kind === 'slider' ? Number((c.min + c.step * Math.floor(rand() * (Math.round((c.max - c.min) / c.step) + 1))).toFixed(4))
            : pick(['', 'mic-1', 'mic-2']);
        if (v !== not) return v;
      }
    };
    const platform = seed % 2 === 0 ? 'mac' : 'windows';
    const defaults = Object.fromEntries(schema(platform).map((e) => [e.id, e.default]));
    const dir = mkdtempSync(join(tmpdir(), 'live-'));
    const path = join(dir, 'config.json');
    writeFileSync(path, '{}');
    const cfg = () => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const valuesOf = (raw: Record<string, unknown>) => current(settingValues(raw), null, platform).values;
    const language = (raw: Record<string, unknown>) => uiLanguage(raw.ui_language, ['zh-Hans']);
    const agentdLive = (raw: Record<string, unknown>) => ({ ...Object.fromEntries(AGENTD_NOTICE_KEYS.map((k) => [k, valuesOf(raw)[k]])), ui_language: language(raw) });
    const readers = {
      fps: (raw: Record<string, unknown>) => ({ userFps: valuesOf(raw).render_fps, batteryLow: valuesOf(raw).battery_low_fps }),
      touch: (raw: Record<string, unknown>) => touchSettings(raw, platform),
      appearance: (raw: Record<string, unknown>) => appearanceOf(valuesOf(raw), true),
      weather: (raw: Record<string, unknown>) => valuesOf(raw).render_weather,
      language,
    };
    type Part = keyof typeof readers;
    const launch = (raw: Record<string, unknown>) => ({ live: liveRenderPayload(raw, shellPlatform()),
      args: Object.fromEntries(avatarKeys(platform).map((k) => [k, valuesOf(raw)[k]])) });
    // Every part as it started from the empty config.json.
    const run = {
      agentd: agentdLive({}), switchesAt: Object.fromEntries(behaviorKeys.map((k) => [k, valuesOf({})[k]])),
      affects: valuesOf({}).state_affects_behavior, renderer: launch({}),
      shell: Object.fromEntries(Object.entries(readers).map(([part, read]) => [part, read({})])) as Record<Part, unknown>,
    };
    let agentdStatus = 200, linkMode: 'ok' | 'rejected' | 'unsent' = 'ok', loginTakes = true, loginOn = false, restartedSoon = false;
    const agentd = { request: async (method: string, route: string, body: Record<string, unknown>) => {
      if (agentdStatus === 0) throw new Error('agentd is down');
      if (agentdStatus === 200) {
        if (route === '/settings/changed') run.agentd = { ...agentdLive(cfg()), ui_language: body.ui_language as ReturnType<typeof language> };
        else if (route === '/behavior/switches') {
          assert.deepEqual(body, behaviorSwitches(cfg(), platform, false, false));
          run.switchesAt = Object.fromEntries(behaviorKeys.map((k) => [k, valuesOf(cfg())[k]]));
        } else if (route === '/character/state/switch') run.affects = body.affects_behavior as boolean;
        else assert.equal(route, '/context/privacy/sync', `${method} ${route}`);
      }
      return { status: agentdStatus, body: Buffer.from('{}') };
    } } as unknown as OpsContext['agentd'];
    const relaunch = () => { run.renderer = launch(cfg()); };
    const link = { connected: true, sendSetRender:(payload: Record<string, unknown>, onResult?: (r: { ok: true } | { ok: false; reason: string }) => void) => {
      if (linkMode === 'unsent') return false;
      if (linkMode === 'ok') run.renderer.live = payload;
      onResult?.(linkMode === 'ok' ? { ok: true } : { ok: false, reason: 'rejected' });
      return true;
    } };
    const shellReads = (part: Part) => () => { run.shell[part] = readers[part](cfg()); };
    let notified: string[] = [];
    const ctx = context(dir, {
      platform, agentd, uiLanguage: () => language(cfg()),
      supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, restart: () => {}, avatar: () => ({ kind: 'running' }),
        restartSoon: () => { restartedSoon = true; run.agentd = agentdLive(cfg()); }, restartAvatar: relaunch } as unknown as OpsContext['supervisor'],
      loginItem: { enabled: () => loginOn, set: (on) => { if (loginTakes) loginOn = on; } },
      saved: { fps: shellReads('fps'), hotkey: () => {}, touch: shellReads('touch'), appearance: shellReads('appearance'),
        weather: shellReads('weather'), language: shellReads('language'),
        renderLive: (keys) => sendLiveRender(link, cfg(), keys, relaunch, () => {}) },
      settingsChanged: (keys) => { notified.push(...keys); },
    });
    const ops = registry(ctx), page = new PageSession(() => {});
    /** By config key: the last save that changed it said it was not applied. */
    const told: Record<string, boolean> = {};
    const trail: unknown[] = [];
    try {
      for (let step = 0; step < STEPS; step += 1) {
        const batch: Record<string, unknown> = {};
        let agentdAsked = false;
        if (step % 3 !== 2) {
          const row = order[(seed * ALONE + step - Math.floor(step / 3)) % order.length]!;
          agentdAsked = agentdRows.includes(row);
          batch[row.id] = valueFor(row, (snapshot(settingValues(cfg()), loginOn, true, platform).saved as Record<string, unknown>)[row.id]);
        } else {
          // Half the picks go to the rows agentd takes, which fewer rows share.
          for (let n = 1 + Math.floor(rand() * 3); n > 0; n -= 1) {
            const row = rand() < 0.5 ? pick(agentdRows) : pick(rows);
            agentdAsked ||= agentdRows.includes(row);
            batch[row.id] = rand() < 0.1 ? null : valueFor(row);
          }
          // 开机启动 is one row of many: ask for a change to it in a third of these saves.
          if (rand() < 1 / 3) batch.login = valueFor(loginRow, loginOn);
        }
        if ('rnd.quality' in batch) for (const id of qualityIds) delete batch[id];
        // A save that asks for a row agentd takes meets a refusing agentd half the time.
        agentdStatus = agentdAsked && rand() < 0.5 ? pick([409, 500, 0]) : pick([200, 200, 200, 200, 200, 200, 409, 500, 0]);
        linkMode = pick(['ok', 'ok', 'ok', 'ok', 'rejected', 'unsent'] as const);
        loginTakes = rand() < 0.8;
        restartedSoon = false;
        notified = [];
        const rawBefore = cfg(), before = settingValues(rawBefore);
        trail.push({ batch, agentdStatus, linkMode, loginTakes });
        const where = `seed=${seed} ${platform} steps=${JSON.stringify(trail)}`;
        const reply = await handle('main', page0, { op: 'settings.save', args: [batch] }, ops, page);
        assert.ok(reply.ok && (reply.value as { error?: string }).error === undefined, `${where} ${JSON.stringify(reply)}`);
        const { restart, notApplied } = reply.value as { restart: string; notApplied: string[] };
        const raw = cfg(), after = settingValues(raw), values = valuesOf(raw);
        const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => before[k] !== after[k]);
        for (const key of changed) told[key] = notApplied.includes(idOf(key));
        // The page reads back what it asked for; 开机启动 reads the system's.
        const shown = snapshot(after, loginOn, true, platform).saved as Record<string, unknown>;
        for (const [id, asked] of Object.entries(batch)) {
          if (id !== 'login') assert.deepEqual(shown[id], asked ?? defaults[id], `${where} ${id} reads back`);
        }
        if ('login' in batch && loginOn !== (batch.login ?? true)) {
          assert.ok(notApplied.includes('login'), `${where} login`);
          if (!loginTakes) loginRefused += 1;
        }
        if (agentdStatus !== 200) {
          if (changed.includes('state_affects_behavior')) stateFailed += 1;
          if (changed.some((k) => k === 'ui_language' || AGENTD_NOTICE_KEYS.includes(k))) noticeFailed += 1;
          if (changed.some((k) => behaviorKeys.includes(k))) switchesFailed += 1;
        }
        if (linkMode === 'rejected' && JSON.stringify(liveRenderPayload(rawBefore, shellPlatform())) !== JSON.stringify(liveRenderPayload(raw, shellPlatform()))) renderRejected += 1;
        assert.deepEqual(changed.filter((k) => !notified.includes(k)), [], `${where} settings.onChange`);
        assert.equal(restartedSoon, restart === 'backend', `${where} restart=${restart}`);
        if (changed.some((k) => k.startsWith('plugins.'))) assert.equal(restart, 'backend', where);
        // agentd: what it read at its last notice or start, else said.
        for (const [key, value] of Object.entries(run.agentd)) {
          const saved = key === 'ui_language' ? language(raw) : values[key];
          if (value !== saved) assert.ok(told[key], `${where} agentd runs ${key}=${String(value)}, saved ${String(saved)}, not said`);
        }
        for (const key of behaviorKeys) {
          if (run.switchesAt[key] !== values[key]) assert.ok(told[key], `${where} agentd switch ${key}=${String(run.switchesAt[key])}, saved ${String(values[key])}, not said`);
        }
        if (run.affects !== values.state_affects_behavior) assert.ok(told.state_affects_behavior, `${where} state_affects_behavior not said`);
        // The renderer and the shell's own parts take every save.
        assert.deepEqual(run.renderer.live, liveRenderPayload(raw, shellPlatform()), `${where} renderer live`);
        assert.deepEqual(run.renderer.args, launch(raw).args, `${where} renderer launch settings`);
        for (const part of Object.keys(readers) as Part[]) assert.deepEqual(run.shell[part], readers[part](raw), `${where} shell ${part}`);
        // Nothing failed: nothing is said.
        if (agentdStatus === 200 && loginTakes) assert.deepEqual(notApplied, [], where);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  assert.ok(loginRefused > 0 && renderRejected > 0, `login refused ${loginRefused}, set_render rejected ${renderRejected}`);
  assert.ok(stateFailed > 0 && noticeFailed > 0 && switchesFailed > 0,
    `agentd refused state_affects_behavior ${stateFailed}, a notice key ${noticeFailed}, a behavior switch ${switchesFailed}`);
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
    let status = 0, discarded = 0;
    const agentd = {
      request: async () => ({ status, body: Buffer.from('{"error":"busy"}') }),
    } as unknown as OpsContext['agentd'];
    const ops = registry({ ...context(dir), agentd }), page = new PageSession(() => {});
    const handleId = 'picked-1';
    page.picked.set(handleId, { purpose: 'session_cwd', path: '/picked/pasted.png', discard: () => { discarded += 1; } });
    const send = () => handle('main', page0, { op: 'agentd.request', args: ['POST', '/sessions', { cwd: { handle: handleId } }] }, ops, page);
    for (const refused of [400, 404, 409, 500]) {
      status = refused;
      const first = await send() as { ok: true; value: { status: number } };
      assert.equal(first.value.status, refused);
      assert.equal(discarded, 0, `discarded on ${refused}`);
      assert.ok(page.picked.has(handleId), `handle kept on ${refused}`);
    }
    status = 201;
    const second = await send() as { ok: true; value: { status: number } };
    assert.equal(second.value.status, 201);
    assert.ok(!page.picked.has(handleId), 'handle consumed on 2xx');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a pasted image sent long after its paste stays as long after its sending as agentd may read it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sent-paste-'));
  try {
    const agentd = { request: async () => ({ status: 201, body: Buffer.from('{}') }) } as unknown as OpsContext['agentd'];
    const ops = registry({ ...context(dir), agentd }), page = new PageSession(() => {});
    const [pasted] = await adoptPasted([{ type: 'image/png', data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer }], page, join(dir, 'pasted'));
    const path = page.picked.get(pasted!.handle)!.path, pastedAt = (Date.now() - PASTED_KEEP_MS + 3600_000) / 1000;
    utimesSync(path, pastedAt, pastedAt);
    page.picked.set(pasted!.handle, { ...page.picked.get(pasted!.handle)!, purpose: 'session_cwd' });
    await handle('main', page0, { op: 'agentd.request', args: ['POST', '/sessions', { cwd: { handle: pasted!.handle } }] }, ops, page);
    dropOldPasted(dir, Date.now() + 2 * 3600_000);
    assert.ok(existsSync(path), 'kept past 48 h from its paste');
    dropOldPasted(dir, Date.now() + PASTED_KEEP_MS + 60_000);
    assert.ok(!existsSync(path), 'gone 48 h after its sending');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agentd.request keeps a pasted file agentd may have taken (a late answer, a dropped connection); one never sent goes with its ended page', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'late-paste-'));
  try {
    let page = new PageSession(() => {}), failure: Error = new Error(''), ended = false;
    const agentd = { request: async () => {
      if (ended) page.end();
      throw failure;
    } } as unknown as OpsContext['agentd'];
    const ops = registry({ ...context(dir), agentd });
    for (const [e, end, kept] of [[new TimedOutError('late'), false, true], [new TimedOutError('late'), true, true],
      [new Error('socket hang up'), true, true], [new NotSentError('refused'), true, false]] as const) {
      [page, failure, ended] = [new PageSession(() => {}), e, end];
      let discarded = false;
      page.picked.set('pasted-1', { purpose: 'session_cwd', path: join(dir, 'pasted.png'), discard: () => { discarded = true; } });
      await handle('main', page0, { op: 'agentd.request', args: ['POST', '/sessions', { cwd: { handle: 'pasted-1' } }] }, ops, page);
      assert.equal(discarded, !kept, `${e.message} ended=${end}`);
      assert.equal(page.picked.has('pasted-1'), false, 'not the page\'s to send again');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
