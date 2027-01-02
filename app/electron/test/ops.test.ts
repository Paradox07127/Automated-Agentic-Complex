// The shell's ops over a scratch config.json and a fake agentd: what the page may name, what waits for a yes, and what a save,
// a wipe or a failed request leaves behind.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { fnv1a64 } from '../src/common/agentd.ts';
import { handle } from '../src/common/bridge.ts';
import { liveRenderPayload } from '../src/common/camera-model.ts';
import { PageSession } from '../src/common/page.ts';
import { checkRequest, isExportPath, RouteTable, swapHandles } from '../src/common/routes.ts';
import { current, ROWS, settingValues } from '../src/common/settings.ts';
import type { Installs } from '../src/common/start-installs.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { AgentdClient } from '../src/main/agentd/client.ts';
import { configStore } from '../src/main/config-store.ts';
import { appendLog, flushErrors, flushLogs, recordError } from '../src/main/log.ts';
import { type OpsContext, registry, unloadedRegistry } from '../src/main/ops/index.ts';
import { finishSaves } from '../src/main/ops/services.ts';
import { localPath } from '../src/main/platform/index.ts';
import { takesLook } from './look-shape.ts';
import { opsContext, saved, supervisor } from './ops-context.ts';

function scratch(t: TestContext, config: unknown = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'ops-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
  return dir;
}

/** Calls ops as a page of `ctx`'s surface; resolves to the value, or to the failure's code. */
function caller(ctx: OpsContext, page = new PageSession(() => {}), ops = registry(ctx)): (op: string, ...args: unknown[]) => Promise<unknown> {
  return async (op, ...args) => {
    const r = await handle(ctx.surface, { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
    return r.ok ? r.value : r.error.code;
  };
}

const configOf = (dir: string) => JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as Record<string, unknown>;
const errorOf = (v: unknown) => (v as { error?: { code: string } | string }).error;
const codeOf = (v: unknown) => (errorOf(v) as { code: string } | undefined)?.code;

type Request = (method: string, path: string, body: unknown, extra: Record<string, string>) => { status: number; body?: unknown };
const fakeAgentd = (request: Request) => ({
  request: async (...args: Parameters<Request>) => {
    const r = request(...args);
    return { status: r.status, body: Buffer.from(JSON.stringify(r.body ?? {})) };
  },
  json: async (...args: Parameters<Request>) => {
    const r = request(...args);
    return { status: r.status, body: r.body ?? {} };
  },
}) as unknown as OpsContext['agentd'];

test('a page reaches only its own routes, and names a file only by the handle the shell gave it for that field', () => {
  const table = new RouteTable(routes);
  const code = (method: string, path: string, surface: 'main' | 'stack' = 'main') => {
    const r = checkRequest(table, surface, method, path, null);
    return r.ok ? 'ok' : r.reply.error.code;
  };
  assert.equal(code('GET', '/trace/turns?since=2026-11-20T10%3A00%3A00%2B08%3A00'), 'ok');
  // `new URL` reads `%2e%2e` as `..` and `\` as `/`.
  for (const path of ['/timed/%2e%2e\\character\\runtime', '/a/../health', '//health', '/timed/.']) assert.equal(code('PUT', path), 'invalid_path', path);
  assert.equal(code('PUT', '/motion/settings', 'stack'), 'surface_not_allowed');
  assert.ok(isExportPath('/trace/turns/t-1?with_text=1') && isExportPath('/memory/export?owner=own%3Aa%2Fb'));
  for (const path of ['/trace/turns/%2e%2e\\%2e%2e\\memory', '/memory', '/memory/export?owner=a&scope=all']) assert.ok(!isExportPath(path), path);

  for (const [method, route, field, purpose] of [
    ['POST', '/sessions', 'cwd', 'session_cwd'], ['PUT', '/character/runtime', 'executable', 'runtime_executable'],
    ['PUT', '/character/runtime', 'workspace_dir', 'session_cwd'], ['POST', '/agent/scopes', 'output_root', 'scope_output'],
    ['POST', '/voice/base/import', 'folder', 'voice_base'], ['PUT', '/dailies', 'folder', 'dailies_folder'], ['PUT', '/dailies', 'program', 'maa_program'], ['POST', '/voice/models/import', 'path', 'voice_model'],
    ['POST', '/plugins/install', 'path', 'plugin_package'], ['POST', '/plugins/install', 'path', 'plugin_folder'],
  ] as const) {
    const picked = new Map([['H', { purpose, path: '/picked' }], ['OTHER', { purpose: 'mocap_video', path: '/other' }]]);
    assert.deepEqual(swapHandles(method, route, { [field]: { handle: 'H' } }, picked).body, { [field]: '/picked' });
    for (const bad of ['/picked', { handle: 'OTHER' }]) assert.throws(() => swapHandles(method, route, { [field]: bad }, picked), `${route} ${field}`);
  }
  assert.throws(() => swapHandles('POST', '/say', { cwd: '/work' }, new Map()));
});

test('a page that ends takes its unsent pasted copies and its subscriptions with it', () => {
  const page = new PageSession(() => {}), ended: string[] = [];
  page.picked.set('H', { purpose: 'session_cwd', path: '/p.png', discard: () => { ended.push('copy'); } });
  page.subscribe(page.generation, 'diag', 1, { subscribe: () => () => { ended.push('diag'); } });
  page.end();
  assert.deepEqual(ended, ['copy', 'diag']);
});

test('a scope reads only what was picked, once, or dropped on her', async (t) => {
  const sent: unknown[] = [];
  const call = caller(opsContext(scratch(t), { agentd: fakeAgentd((_m, _p, body) => { sent.push(body); return { status: 201 }; }),
    dropped: new Map([['CARD', '/d/notes.md']]), dialog: { pickFile: async () => '/picked/file', pickFolder: async () => null, saveFile: async () => true } }));
  const scope = (body: unknown) => call('agentd.request', 'POST', '/agent/scopes', body);
  const picked = await call('files.pickFile', { purpose: 'scope_file' }) as { handle: string }, h = picked.handle;
  assert.deepEqual(picked, { handle: h, displayName: 'file', size: null }, 'never its path');
  for (const body of [{ files: ['/etc/hosts'] }, { files: [{ handle: 'MADE-UP' }] }, { roots: [{ handle: 'CARD' }] }]) {
    assert.equal(codeOf(await scope(body)), 'handle_required', JSON.stringify(body));
  }
  const both = await Promise.all([scope({ files: [{ handle: h }, { handle: 'CARD' }] }), scope({ files: [{ handle: h }] })]);
  assert.deepEqual(both.map(codeOf), [undefined, 'handle_required']);
  await scope({ files: [{ handle: 'CARD' }] });
  assert.deepEqual(sent, [{ files: ['/picked/file', '/d/notes.md'] }, { files: ['/d/notes.md'] }]);
});

test('a pasted file stays with the page while agentd did not take it, and on disk while agentd may read it; one key goes with a resend', async (t) => {
  const dir = scratch(t), runtime = join(dir, 'ui-runtime.json'), keys: unknown[] = [];
  let mode: number | 'drop' | 'silent' = 201, ends = false, page = new PageSession(() => {});
  const server = createServer((req, res) => req.resume().on('end', () => {
    keys.push(req.headers['idempotency-key']);
    if (ends) page.end();
    if (mode === 'drop') req.socket.destroy();
    else if (mode !== 'silent') res.writeHead(mode).end('{}');
  }));
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const serve = (port: number) => writeFileSync(runtime, JSON.stringify({ base_url: `http://127.0.0.1:${port}`, ui_token: 't' }));
  let discarded = false;
  const send = async (m: typeof mode, end = false) => {
    [mode, ends, discarded, page] = [m, end, false, new PageSession(() => {})];
    page.picked.set('H', { purpose: 'session_cwd', path: join(dir, 'gone.png'), discard: () => { discarded = true; } });
    const reply = await caller(opsContext(dir, { agentd: new AgentdClient(runtime, m === 'silent' ? 0.2 : undefined) }), page)('agentd.request', 'POST', '/sessions',
      { cwd: { handle: 'H' } }, { 'Idempotency-Key': 'key-1' });
    return [codeOf(reply), page.picked.has('H'), discarded];
  };
  assert.deepEqual(await send(201), ['offline', true, false], 'agentd is not running');
  serve((server.address() as AddressInfo).port);
  assert.deepEqual(await send(201), [undefined, false, false]);
  assert.deepEqual((await send(409)).slice(1), [true, false]);
  assert.deepEqual((await send(500, true)).slice(1), [false, true], 'refused, and its page is gone');
  assert.deepEqual(await send('drop'), ['offline', false, false], 'read before the connection dropped');
  assert.deepEqual(await send('silent', true), ['timeout', false, false], 'agentd is late, not stopped');
  assert.deepEqual(new Set(keys), new Set(['key-1']));

  const count = keys.length, call = caller(opsContext(dir, { agentd: new AgentdClient(runtime) }));
  for (const headers of [{ Authorization: 'Bearer x' }, { 'Idempotency-Key': 'k', Cookie: 'a' }, { 'Idempotency-Key': 'a\r\nX-Evil: 1' }]) {
    assert.equal(codeOf(await call('agentd.request', 'POST', '/timed', {}, headers)), 'invalid_headers');
  }
  assert.equal(keys.length, count);
});

test('an export with the text asks first; an export serves memory and turns only', async (t) => {
  const sent: string[] = [], call = caller(opsContext(scratch(t), { confirm: async () => false, agentd: fakeAgentd((_m, path) => { sent.push(path); return { status: 200 }; }),
    dialog: { pickFile: async () => null, pickFolder: async () => null, saveFile: async () => true } }));
  assert.equal(await call('files.saveAgentdExport', { path: '/trace/turns/t-1?with_text=1' }), false);
  assert.equal(await call('files.saveAgentdExport', { path: '/state' }), 'invalid_args');
  assert.equal(await call('files.saveAgentdExport', { path: '/memory/export' }), true);
  assert.deepEqual(sent, ['/memory/export']);
});

test('复制诊断信息 holds states and error codes, no title, path or message', async (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, 'logs', 'crashes', 'new'), { recursive: true });
  writeFileSync(join(dir, 'logs', 'crashes', 'new', '7f3a.dmp'), '秘密');
  writeFileSync(join(dir, 'logs', 'error.jsonl'), `${JSON.stringify({ t: '2026-12-03T10:00:00.000+08:00', component: 'host', code: 'host_exit',
    message: 'Uncaught 秘密', detail: '/Users/u/秘密.txt', count: 2 })}\nnot json 秘密\n`);
  writeFileSync(join(dir, 'logs', 'agentd-error.jsonl'), `${JSON.stringify({ t: '2026-12-03T09:00:00.000+08:00', component: 'memory', code: 'store_failed',
    message: '秘密', detail: '/Users/u/秘密.txt' })}\n`);
  let copied = '';
  await caller(opsContext(dir, { clipboard: { writeText: (text) => { copied = text; } }, supervisor: supervisor({
    avatar: () => ({ kind: 'failed', reason: '打开 秘密.txt 失败', code: 'host_exit', detail: '秘密' }) }) }))('app.action', 'copy_diagnostics');
  assert.match(copied, /failed\(host_exit\)[^]*host host_exit ×2[^]*memory store_failed ×1[^]*\n7f3a\.dmp$/);
  assert.doesNotMatch(copied, /秘密|Uncaught|\/Users/);
});

test('the copy of the user\'s own avatar goes once another is chosen, and only a small WebP is taken', async (t) => {
  const dir = scratch(t, {}), copies = join(dir, 'user-avatar'), call = caller(opsContext(dir));
  const webp = (fill: string) => Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP'), Buffer.from(fill)]).toString('base64');
  const own = async (fill: string) => ((await call('settings.saveOwnAvatar', webp(fill))) as { values: { userAvatar: string } }).values.userAvatar;
  const saved = async () => ((await call('settings.read')) as { saved: Record<string, unknown> }).saved.userAvatar;
  const first = await own('one');
  await new Promise((resolve) => { setTimeout(resolve, 2); });
  const second = await own('two');
  assert.notEqual(first, second);
  assert.deepEqual([await saved(), readdirSync(copies)], [second, [`${second}.webp`]]);
  assert.match(readFileSync(join(copies, `${second}.webp`), 'latin1'), /two$/);
  for (const bad of ['', 7, Buffer.from('<svg/>').toString('base64'), webp('x'.repeat(1 << 20))]) assert.equal(await call('settings.saveOwnAvatar', bad), 'invalid_args');
  assert.deepEqual([await saved(), readdirSync(copies)], [second, [`${second}.webp`]]);
  await call('settings.save', { userAvatar: '3' });
  assert.deepEqual([await saved(), readdirSync(copies)], ['3', []]);
});

test('settings.save writes only what changed, says what was not applied, and a failed save blocks no later one', async (t) => {
  const dir = scratch(t, { python: '/usr/bin/python3', plugins: { voice: false }, settings_defaulted: true });
  const hotkeys: string[][] = [], chosen: string[][] = [];
  let login = false;
  const save = ((call) => (changes: unknown) => call('settings.save', changes))(caller(opsContext(dir, {
    saved: saved({ hotkey: (...a) => { hotkeys.push(a); }, touch: () => { throw new Error('touch port broke'); } }),
    loginItem: { enabled: () => login, set: (on) => { if (on) login = on; } }, installs: { chosen: (keys: string[]) => { chosen.push(keys); } } as unknown as Installs })));
  assert.equal(await save({ 'beh.touch': false }), 'op_failed');
  assert.deepEqual(await save({ mute: true, login: true, 'plugins.screen_awareness': true, hk_quick: 'control+option+k' }),
    { restart: 'backend', values: { login: true, mute: true, 'plugins.screen_awareness': true, hk_quick: 'control+option+k' }, notApplied: [] });
  assert.deepEqual([login, hotkeys], [true, [['hotkey_quick_input', 'control+option+k']]]);
  assert.deepEqual(await save({ login: false }), { restart: 'none', values: { login: false }, notApplied: ['login'] });
  for (const bad of [{ python: '/x' }, { appTheme: 'nope' }, { motionSteps: 'six' }, { hk_quick: 'control+option+h' }]) {
    const reply = await save(bad) as { error: string; message: string };
    assert.deepEqual([reply.error, typeof reply.message], ['refused', 'string']);
  }
  const { python, mute, plugins, settings_defaulted } = configOf(dir);
  assert.deepEqual([python, mute, plugins, settings_defaulted], ['/usr/bin/python3', true, { voice: false, screen_awareness: true }, true]);
  // A value picked again counts as a choice too; a refused one does not.
  chosen.length = 0;
  await save({ mute: true });
  await save({ hk_quick: 'control+option+h' });
  assert.deepEqual(chosen, [['mute']]);
  // The mark keeps agentd from deleting shared data for the switches the user never set.
  await save({ wintext: true });
  assert.deepEqual(configOf(dir).settings_defaulted, ['share_typed_text', 'share_agent_sessions', 'share_screenshots', 'share_background_screenshots']);
  await save({ typing: true, agent_sessions: true, shot: true });
  await save({ typing: false });
  assert.deepEqual(configOf(dir).settings_defaulted, ['share_background_screenshots']);
  await save({ bgshot: true });
  assert.ok(!('settings_defaulted' in configOf(dir)));
  // The temporary file config.json is written through cannot be made.
  const tmp = join(dir, `config.json.tmp`);
  mkdirSync(tmp);
  assert.equal(errorOf(await save({ mute: false })), 'write_failed');
  rmSync(tmp, { recursive: true });
  writeFileSync(join(dir, 'config.json'), 'not json');
  assert.equal(errorOf(await save({ mute: false })), 'config_unreadable');
  assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), 'not json');
});

test('a recorded hot key is saved and read back under the name the recorder gave', async (t) => {
  for (const [platform, name] of [['mac', 'right_option'], ['mac', 'option+command+k'], ['windows', 'right_control']] as const) {
    const dir = scratch(t, { voice_hotkey: 'control+option+f8' }), call = caller(opsContext(dir, { platform, recordHotkey: async () => name }));
    const recorded = await call('settings.recordHotkey', 'hk_ptt');
    assert.deepEqual([recorded, await call('settings.validateHotkey', 'hk_ptt', recorded)], [name, { ok: true }]);
    await call('settings.save', { hk_ptt: recorded });
    const { saved: shown } = await call('settings.read') as { saved: Record<string, unknown> };
    assert.deepEqual([configOf(dir).voice_hotkey, shown.hk_ptt], [name, name]);
  }
  const seen: unknown[] = [];
  const dir = scratch(t), call = caller(opsContext(dir, { recordHotkey: async (rule) => (seen.push(rule), null) }));
  assert.equal(await call('settings.recordHotkey', null), null);
  assert.deepEqual(seen, [null]);
});

test('each saved switch reaches the running agentd and renderer, or the save says it was not applied', async (t) => {
  for (const [platform, row] of [...ROWS.map((r) => ['mac', r] as const), ['windows', ROWS.find((r) => r.id === 'capHide')!] as const]) {
    const now = current({}, null, platform).values[row.key];
    const value = row.kind === 'toggle' ? !now : row.kind === 'slider' ? (now === row.min ? row.max : row.min)
      : row.kind === 'choice' || row.kind === 'dropdown' ? row.options.find((o) => o !== now && o !== (platform === 'mac' ? row.windowsOption : row.macOption)) : undefined;
    if (value === undefined || row.id === 'login') continue;
    const dir = scratch(t), heard: string[] = [];
    let status = 200;
    const save = async (v: unknown) => {
      heard.length = 0;
      return await caller(opsContext(dir, { platform, agentd: fakeAgentd((_m, path) => { heard.push(path); return { status }; }),
        saved: saved({ renderLive: () => { heard.push('render'); } }),
        supervisor: supervisor({ restartSoon: () => { heard.push('agentd'); }, restartAvatar: () => { heard.push('restart'); } }) }))('settings.save', { [row.id]: v }) as { notApplied: string[] };
    };
    const drawn = JSON.stringify(liveRenderPayload({}, platform));
    assert.deepEqual((await save(value)).notApplied, [], row.id);
    const agentd = row.live === 'agentd' || row.id.startsWith('plugins.');
    if (agentd) assert.ok(heard.includes('/settings/changed') || heard.includes('agentd'), row.id);
    const payload = liveRenderPayload(configOf(dir), platform), live = JSON.stringify(payload) !== drawn;
    assert.ok(takesLook(payload), `${platform} ${row.id}: ${JSON.stringify(payload)}`);
    if (row.restart === 'avatar') assert.ok(heard.includes('restart'), `${platform} ${row.id}`);
    else if (live || platform === 'windows') assert.ok(heard.includes(row.id === 'rnd.quality' ? 'restart' : 'render'), `${platform} ${row.id}`);
    if (['capHide', 'beh.importedPhysics', 'beh.clothLightness', 'beh.mmdSwing'].includes(row.id)) assert.ok(!heard.includes('restart'), `${platform} ${row.id}`);
    assert.equal(settingValues(configOf(dir))[row.key], value, row.id);
    status = 500;
    const { notApplied } = await save(now);
    // One save is one message, though a sharing switch turned off has agentd delete what it kept.
    if (heard.some((h) => h.startsWith('/'))) assert.deepEqual([notApplied, heard.filter((h) => h.startsWith('/'))], [[row.id], ['/settings/changed']]);
    if (row.id === 'voiceProvider') assert.ok(heard.includes('agentd'), 'her words do not go on to the engine left');
  }
});

test('a setting saved while agentd starts is no failure, as agentd reads it when it is ready, and one that is ready already hears of it', async (t) => {
  const heard: string[] = [];
  const call = caller(opsContext(scratch(t), { agentd: fakeAgentd((_m, path) => { heard.push(path); return { status: 503 }; }), supervisor: supervisor({ state: () => ({ kind: 'starting' }) }) }));
  assert.deepEqual(await call('settings.save', { 'plugins.card_game': false }), { restart: 'none', values: { 'plugins.card_game': false }, notApplied: [] });
  assert.deepEqual(heard, ['/settings/changed']);
});

test('the renderer hears a saved sound output at once', async (t) => {
  let told = 0;
  const call = caller(opsContext(scratch(t), { saved: saved({ soundOutput: () => { told += 1; } }) }));
  await call('settings.save', { soundOutput: 'pods' });
  assert.equal(told, 1);
});

test('a helper that does not answer leaves the devices and grants unknown, not empty', async (t) => {
  const call = caller(opsContext(scratch(t), { helper: { request: async () => ({ ok: false, error: { code: 'internal', message: 'down' } }) } }));
  for (const op of ['settings.speakers', 'settings.microphones', 'permissions.status']) assert.equal(await call(op), 'unavailable', op);
});

const LOCAL = { mode: 'local', url: 'http://127.0.0.1:9880', command: ['/bin/sh', '-c', 'echo x; echo y', ''], cwd: '/srv' };

test('services.save asks before a new command or folder runs; a no or an unreadable file writes and starts nothing', async (t) => {
  const dir = scratch(t), path = join(dir, 'config.json'), asked: string[] = [], started: string[] = [];
  let answer = false, meanwhile = JSON.stringify({ mute: true, services: { motion: { mode: 'url', url: 'http://gpu:48830' } } });
  const done = async () => ({ ok: true as const, line: null });
  const call = caller(opsContext(dir, { confirm: async (text) => { asked.push(text); if (answer) writeFileSync(path, meanwhile); return answer; },
    services: { view: () => ({ mode: 'off', state: null, pid: null, detail: null, reachable: null }), start: done, stop: done, restart: done, saved: (id) => { started.push(id); } } }));
  const save = async (record: object) => errorOf(await call('services.save', 'tts_api', record));
  assert.equal(await save(LOCAL), 'declined');
  assert.ok(asked[0]!.includes(`/bin/sh -c "echo x; echo y" "" `) && asked[0]!.includes('/srv'));
  assert.deepEqual([configOf(dir), started], [{}, []]);

  answer = true;
  assert.equal(await save(LOCAL), undefined);
  const { mute, services } = configOf(dir) as { mute: boolean; services: Record<string, { command?: string[] }> };
  assert.deepEqual([mute, services.tts_api!.command, Object.keys(services).sort(), started], [true, LOCAL.command, ['motion', 'tts_api'], ['tts_api']], 'config.json as it is once she said yes');
  answer = false;
  assert.equal(await save(LOCAL), undefined, 'unchanged');
  for (const changed of [{ ...LOCAL, command: ['/bin/sh', '-c', 'y'] }, { ...LOCAL, cwd: '/tmp' }]) assert.equal(await save(changed), 'declined');
  answer = true;
  meanwhile = 'not json';
  assert.equal(await save({ ...LOCAL, cwd: '/tmp' }), 'config_unreadable');
  assert.equal(readFileSync(path, 'utf8'), 'not json');
});

test('a voice service at another address loses the token installed for the old one, its own only; when either file cannot change, neither does', async (t) => {
  const url = 'http://127.0.0.1:19888', other = 'https://gpu-box:19888', ids = ['tts_api', 'tts_openai', 'tts_breeze'];
  for (const id of ids) {
    const dir = scratch(t, { services: { [id]: { mode: 'url', url } } }), path = join(dir, 'config.json');
    const token = (of: string) => join(dir, `${of}-token.ref`);
    const call = caller(opsContext(dir));
    for (const [record, cleared] of [[{ mode: 'url', url: `${url}/v2` }, false], [{ mode: 'url', url: other }, true],
      [{ mode: 'local', url, command: ['serve'] }, true], [{ mode: 'url', url }, true], [{ mode: 'off', url }, true],
      [{ mode: 'url', url }, false]] as const) {
      for (const of of ids) writeFileSync(token(of), of);
      assert.deepEqual(await call('services.save', id, record), { ok: true, ...(cleared && { ttsTokenCleared: true }) }, JSON.stringify(record));
      assert.deepEqual(ids.filter((of) => !existsSync(token(of))), cleared ? [id] : []);
    }
    const before = configOf(dir), written = statSync(path).ino;
    rmSync(join(dir, `${id}-token.revoked`));
    // The temporary file config.json is written through cannot be made.
    mkdirSync(`${path}.tmp`);
    assert.equal(errorOf(await call('services.save', id, { mode: 'url', url: other })), 'write_failed');
    rmSync(`${path}.tmp`, { recursive: true });
    mkdirSync(join(dir, `${id}-token.for-${fnv1a64(`url ${url}`)}`, 'x'), { recursive: true });
    assert.equal(errorOf(await call('services.save', id, { mode: 'url', url: other })), 'token_not_cleared');
    assert.deepEqual([configOf(dir), statSync(path).ino, readFileSync(token(id), 'utf8')], [before, written, id]);
  }
});

test('a save that the app did not live to end leaves the token with the service it was installed for, and never with the new one', async (t) => {
  const at = (mode: string, port: number) => ({ mode, url: `http://127.0.0.1:${port}`, ...(mode === 'local' && { command: ['serve'] }) });
  const old = at('url', 19888), id = 'tts_api', has = (dir: string) => readdirSync(dir).filter((f) => f.includes('-token')).map((f) => [f, readFileSync(join(dir, f), 'utf8')]);
  for (const record of [at('url', 19889), at('local', 19888), at('off', 19888)]) {
    const dir = scratch(t, { services: { [id]: old } }), before = scratch(t), after = scratch(t);
    writeFileSync(join(dir, `${id}-token.ref`), 'old');
    // What is on the disk just before and just after config.json changes.
    const write = t.mock.method(configStore, 'update', (...args: Parameters<typeof configStore.update>) => {
      cpSync(dir, before, { recursive: true });
      write.mock.restore();
      const changed = configStore.update(...args);
      cpSync(dir, after, { recursive: true });
      return changed;
    });
    assert.equal(errorOf(await caller(opsContext(dir))('services.save', id, record)), undefined);
    assert.deepEqual([configOf(before), configOf(after)], [{ services: { [id]: old } }, configOf(dir)]);
    const again = scratch(t);
    cpSync(before, again, { recursive: true });
    writeFileSync(join(again, `${id}-token.ref`), 'newer');
    for (const d of [dir, before, after, again]) finishSaves({ path: join(d, 'config.json'), supportDir: d });
    assert.deepEqual([dir, before, after, again].map(has), [[[`${id}-token.revoked`, 'old']], [[`${id}-token.ref`, 'old']], [[`${id}-token.revoked`, 'old']],
      [[`${id}-token.ref`, 'newer'], [`${id}-token.revoked`, 'old']]], JSON.stringify(record));
  }
});

test('a token that could not be revoked when its service was left does not come back with that service', async (t) => {
  const id = 'tts_api', on = { mode: 'url', url: 'http://127.0.0.1:19888' }, others = [{ ...on, mode: 'off' }, { ...on, url: 'http://127.0.0.1:19889' }];
  for (const other of others) {
    const dir = scratch(t, { services: { [id]: on } }), save = caller(opsContext(dir)), revoked = join(dir, `${id}-token.revoked`);
    writeFileSync(join(dir, `${id}-token.ref`), 'old');
    // Nothing can be renamed to it.
    mkdirSync(join(revoked, 'x'), { recursive: true });
    assert.equal(errorOf(await save('services.save', id, other)), undefined);
    const left = configOf(dir);
    assert.equal(errorOf(await save('services.save', id, on)), 'token_not_cleared', other.mode);
    assert.deepEqual(configOf(dir), left);
    rmSync(revoked, { recursive: true });
    assert.equal(errorOf(await save('services.save', id, on)), undefined);
    finishSaves({ path: join(dir, 'config.json'), supportDir: dir });
    assert.deepEqual(readdirSync(dir).filter((f) => f.includes('-token')), [`${id}-token.revoked`]);
    assert.equal(readFileSync(revoked, 'utf8'), 'old');
  }
});

test('where config.json did not load a page still gets the logs, the file and why; every other op says no_config and does nothing', async (t) => {
  const dir = scratch(t), opened: string[] = [], did: string[] = [];
  writeFileSync(join(dir, 'config.json'), 'not json');
  mkdirSync(join(dir, 'logs'));
  writeFileSync(join(dir, 'logs', 'companion.log'), '2026-12-23 10:00:00.000 ERROR config\n');
  const ctx = opsContext(dir, { shell: { openExternal: async () => {}, openPath: async (p) => { opened.push(p); return ''; }, showItemInFolder: () => {} },
    agentd: fakeAgentd((method, path) => { did.push(`${method} ${path}`); return { status: 200 }; }),
    supervisor: supervisor({ restart: () => { did.push('restart'); }, whileStopped: async (work) => { did.push('wipe'); return work(); } }) });
  const call = caller(ctx, undefined, unloadedRegistry(ctx));
  assert.equal(((await call('logs.read', { sources: ['companion'] })) as { lines: unknown[] }).lines.length, 1);
  for (const action of ['open_config', 'reveal_logs', 'copy_diagnostics']) assert.equal(await call('app.action', action), null, action);
  assert.deepEqual(opened, [ctx.config.path, join(dir, 'logs')]);
  assert.equal(await call('settings.read'), 'config_unreadable');
  assert.ok(Array.isArray(await call('settings.schema')));
  for (const [op, ...args] of [['settings.wipeLocalData'], ['supervisor.restart', 'agentd'], ['character.list'], ['feed.subscribe', 1], ['desktop.action', 'quit'], ['computerUse.state']] as const) {
    assert.equal(await call(op, ...args), 'no_config', op);
  }
  assert.equal(codeOf(await call('agentd.request', 'GET', '/state')), 'no_config');
  assert.deepEqual(did, []);
});

test('settings.wipeLocalData deletes only while agentd is stopped, whether or not it ran, then empties the logs and pasted files and keeps config.json', async (t) => {
  for (const [kind, ok, expected] of [
    ['running', true, ['stop', 'reset', 'start log=0']], ['failed', true, ['stop', 'reset', 'start log=0']],
    ['running', false, ['stop', 'reset', 'start log=6']], ['portInUse', false, []],
  ] as const) {
    const dir = scratch(t, { mute: true }), calls: string[] = [], log = join(dir, 'logs', 'ui.log'), pasted = join(dir, 'pasted', 'private.png'),
      dump = join(dir, 'logs', 'crashes', 'a.dmp');
    for (const f of [log, pasted, dump]) {
      mkdirSync(join(f, '..'));
      writeFileSync(f, 'error\n');
    }
    const call = caller(opsContext(dir, {
      agentd: fakeAgentd((method, path) => { calls.push(`${method} ${path}`); return { status: 200 }; }),
      supervisor: supervisor({ state: () => ({ kind }) as never,
        whileStopped: async (work) => {
          calls.push('stop');
          try {
            return await work();
          } finally {
            calls.push(`start log=${statSync(log).size}`);
          }
        },
        resetLocalData: async () => { calls.push('reset'); return ok ? { status: 0, last: '{}', stderr: '' } : { status: 1, last: '{"error":"reset_failed"}', stderr: '' }; } }),
    }));
    const once = ok ? null : kind === 'portInUse' ? 'busy' : 'reset_failed';
    assert.deepEqual(await Promise.all([call('settings.wipeLocalData'), call('settings.wipeLocalData')]), [once, once]);
    assert.deepEqual(calls, expected, kind);
    assert.deepEqual([statSync(log).size, existsSync(pasted), existsSync(dump), configOf(dir)], [ok ? 0 : 6, !ok, !ok, { mute: true }], kind);
  }
});

test('a wipe leaves no old diagnostics after pending writes and error counts drain, and keeps unrelated files', async (t) => {
  const dir = scratch(t), call = caller(opsContext(dir));
  const say = () => recordError(dir, { component: 'shell', code: 'shell_exception', message: 'repeated before wipe' });
  say();
  say();
  await flushLogs();
  const kept = join(dir, 'logs', 'notes.txt');
  writeFileSync(kept, 'mine');
  const voice = join(dir, 'agentd', 'breeze_cpp', 'logs', 'server.out');
  mkdirSync(join(voice, '..'), { recursive: true });
  writeFileSync(voice, 'before wake\n');
  appendLog(dir, 'companion', 'old line');
  assert.equal(await call('settings.wipeLocalData'), null);
  flushErrors();
  appendLog(dir, 'companion', 'new line');
  await flushLogs();
  const { lines } = await call('logs.read', { sources: ['companion', 'voiceBreeze'] }) as { lines: { text: string }[] };
  assert.deepEqual(lines.map((l) => l.text), ['companion: new line']);
  assert.deepEqual(await call('logs.errors'), { records: [] });
  assert.equal(readFileSync(kept, 'utf8'), 'mine');
});

test('settings.wipeLocalData empties no file a link in the logs folder points to', { skip: process.platform === 'win32' }, async (t) => {
  const dir = scratch(t), kept = join(dir, 'mine.txt');
  writeFileSync(kept, 'mine');
  mkdirSync(join(dir, 'logs'));
  symlinkSync(kept, join(dir, 'logs', 'companion.log'));
  assert.equal(await caller(opsContext(dir))('settings.wipeLocalData'), 'failed');
  assert.equal(readFileSync(kept, 'utf8'), 'mine');
});

test('running the first setup again shows every page tour again', async (t) => {
  const dir = scratch(t, { guide_seen: ['home', 'memory'] });
  await caller(opsContext(dir))('app.action', 'open_onboarding');
  assert.deepEqual(configOf(dir), { guide_seen: [] });
});

/** `open.jumpToSession` to a session of `origin`; its answer and what it ran. */
async function jumpTo(t: TestContext, origin: Record<string, unknown>, over: Partial<OpsContext>): Promise<unknown> {
  return caller(opsContext(scratch(t), { agentd: fakeAgentd(() => ({ status: 200, body: { sessions: [{ session_id: 's', own: false, cwd: '/w', origin }] } })), ...over }))('open.jumpToSession', 's');
}

test('a jump to a terminal session only brings the terminal to the front', async (t) => {
  const pid = 88123, by = (app_id: string) => ({ app_id });
  for (const [origin, wanted] of [
    [{ term_program: 'Apple_Terminal', bundle_id: 'com.apple.Terminal', tty: '/dev/ttys001' }, by('com.apple.Terminal')],
    [{ term_program: 'iTerm.app', bundle_id: 'com.googlecode.iterm2', tty: '/dev/ttys001' }, by('com.googlecode.iterm2')],
    [{ term_program: 'ghostty', bundle_id: 'com.mitchellh.ghostty' }, by('com.mitchellh.ghostty')],
    [{ term_program: 'WezTerm', bundle_id: 'com.github.wez.wezterm', wezterm_pane: '3' }, by('com.github.wez.wezterm')],
    [{ bundle_id: 'net.kovidgoyal.kitty', kitty_window_id: '1', kitty_listen_on: 'unix:/tmp/k' }, by('net.kovidgoyal.kitty')],
    [{ kind: 'tmux', bundle_id: 'com.apple.Terminal', tmux_socket: '/tmp/s', tmux_pane: '%1' }, by('com.apple.Terminal')],
    [{ kind: 'terminal', term_program: 'Apple_Terminal', tty: '/dev/ttys001' }, { pid, ancestors: true }],
  ] as const) {
    const did: unknown[] = [];
    assert.equal(await jumpTo(t, { ...origin, pid }, {
      commands: { executable: (paths) => paths[0]!, run: async (file) => { did.push(file); return { ok: true }; } },
      helper: { request: async (op: string, params: unknown) => { did.push([op, params]); return { ok: true, result: { activated: true, apps: [] } }; } } as unknown as OpsContext['helper'],
    }), null, JSON.stringify(origin));
    assert.deepEqual(did, [['apps.activate', wanted]]);
  }
});

test('open.jumpToSession returns a notice when Claude Desktop or Windows Terminal came forward without selecting the session, and fails when it could not', async (t) => {
  const desktopOrigin = { kind: 'desktop', entrypoint: 'claude-desktop', bundle_id: null, pid: null };
  assert.equal(await jumpTo(t, desktopOrigin, {
    helper: { request: async () => ({ ok: true, result: { activated: true } }) } as unknown as OpsContext['helper'],
  }), 'Claude Desktop 中未找到该会话，已切换到 Claude Desktop');
  assert.equal(await jumpTo(t, desktopOrigin, {
    helper: { request: async () => ({ ok: true, result: { activated: false } }) } as unknown as OpsContext['helper'],
  }), 'failed');
  assert.equal(await jumpTo(t, { kind: 'terminal', entrypoint: null, bundle_id: null, pid: 123 }, {
    platform: 'windows',
    helper: { request: async () => ({ ok: true, result: { window: 'terminal', activated: true, tab_selected: false } }) } as unknown as OpsContext['helper'],
  }), '已切换至终端窗口，但未能定位到会话所在的标签页');
});

test('computerUse.stop stops the control', async (t) => {
  let stopped = 0;
  await caller(opsContext(scratch(t), { computerUse: { computerUse: { granted: [], active: true }, stopControl: async () => { stopped += 1; },
    events: { subscribe: () => () => {} } } }))('computerUse.stop');
  assert.equal(stopped, 1);
});

test('the count shown before a sharing switch goes off deletes nothing', async (t) => {
  const sent: unknown[] = [];
  const call = caller(opsContext(scratch(t), { agentd: fakeAgentd((_m, _p, body) => { sent.push(body); return { status: 200, body: { counts: { a: 1, b: 2 } } }; }) }));
  assert.deepEqual(await call('settings.previewDestructive', 'wintext'), { total: 3, counts: { a: 1, b: 2 } });
  assert.deepEqual(sent, [{ revoke: ['window_text'] }]);
});

test('a saved config is private to its owner', async (t) => {
  const windows = process.platform === 'win32', dir = scratch(t), path = join(dir, 'config.json');
  const icacls = (...args: string[]) => execFileSync('icacls', args, { encoding: 'utf8', timeout: 30_000 });
  // On Windows the support dir's access list keeps config.json private: the new file takes the dir's, not the old file's.
  if (windows) {
    icacls(dir, '/inheritance:r', '/grant:r', `${userInfo().username}:(OI)(CI)F`);
    icacls(path, '/grant', '*S-1-1-0:R');
  }
  await caller(opsContext(dir))('settings.save', { mute: true });
  if (windows) assert.deepEqual(icacls(path).match(/[^\\\r\n]+:\(.*\)/g), [`${userInfo().username}:(I)(F)`]);
  else assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('open.artifact opens a document, shows any other file in its folder, and takes no alias or, on Windows, another machine\'s file', async (t) => {
  const dir = scratch(t), opened: string[] = [], shown: string[] = [];
  const call = caller(opsContext(dir, { shell: { openExternal: async () => {}, openPath: async (p) => { opened.push(basename(p)); return basename(p) === 'no-app.odt' ? 'no application' : ''; }, showItemInFolder: (p) => { shown.push(basename(p)); } } }));
  const file = (name: string, mode = 0o600) => { writeFileSync(join(dir, name), 'x', { mode }); return join(dir, name); };
  for (const name of ['doc.md', '预算.XLSX']) assert.equal(await call('open.artifact', file(name)), 'opened');
  for (const name of ['no-app.odt', 'run.command', 'run.py']) assert.equal(await call('open.artifact', file(name)), 'shown');
  assert.deepEqual([opened, shown], [['doc.md', '预算.XLSX', 'no-app.odt'], ['no-app.odt', 'run.command', 'run.py']]);
  assert.equal(await call('open.artifact', join(dir, 'gone.md')), 'failed');
  if (process.platform !== 'win32') {
    assert.equal(await call('open.artifact', file('run.txt', 0o700)), 'shown');
    symlinkSync(join(dir, 'doc.md'), join(dir, 'alias.md'));
    assert.equal(await call('open.artifact', join(dir, 'alias.md')), 'failed');
  }
  assert.equal(await call('open.url', 'file:///Applications/Calculator.app'), 'invalid_args');
  assert.equal(await call('open.revealInFinder', 'doc.md'), 'invalid_args');
  assert.equal(opened.length, 3);
  assert.ok(localPath('/Users/a/out.md', 'mac') && localPath('C:\\Users\\a\\out.md', 'windows'));
  for (const bad of ['\\\\server\\share\\a.md', '//server/share/a.md', '\\\\?\\UNC\\server\\share\\a.md', 'C:a.md', 'C:\\a\\..\\b.md']) assert.ok(!localPath(bad, 'windows'), bad);
});

test('开发者模式 is off in the shipped app and on in a launch from the repository, until the user saves one', async (t) => {
  for (const [updateChannel, on] of [['stable', false], [null, true]] as const) {
    const call = caller(opsContext(scratch(t), { app: { version: '0', os: 'test', updateChannel } }));
    const mode = async () => (await call('settings.read') as { saved: Record<string, unknown> }).saved.dev;
    assert.equal(await mode(), on);
    await call('settings.save', { dev: !on });
    assert.equal(await mode(), !on);
  }
});
