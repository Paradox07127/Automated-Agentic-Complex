// The shell's ops over a scratch config.json and a fake agentd: what the page may name, what waits for a yes, and what a save,
// a wipe or a failed request leaves behind.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { handle } from '../src/common/bridge.ts';
import { liveRenderPayload } from '../src/common/camera-model.ts';
import { PageSession } from '../src/common/page.ts';
import { checkRequest, isExportPath, RouteTable, swapHandles } from '../src/common/routes.ts';
import { current, ROWS, settingValues } from '../src/common/settings.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { AgentdClient } from '../src/main/agentd/client.ts';
import { adoptPasted, dropOldPasted, PASTED_KEEP_MS } from '../src/main/ops/adopt.ts';
import { closeEndedApproval } from '../src/main/ops/agentd.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';
import { systemCommands } from '../src/main/ops/jump.ts';
import { localPath, shellPlatform } from '../src/main/platform/index.ts';
import { opsContext } from './ops-context.ts';
import { until } from './wait.ts';

function scratch(t: TestContext, config: unknown = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'ops-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
  return dir;
}

/** Calls ops as a page of `ctx`'s surface; resolves to the value, or to the failure's code. */
function caller(ctx: OpsContext, page = new PageSession(() => {})): (op: string, ...args: unknown[]) => Promise<unknown> {
  const ops = registry(ctx);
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
  for (const path of ['/schedules/%2e%2e\\character\\runtime', '/a/../health', '//health', '/schedules/.']) assert.equal(code('PUT', path), 'invalid_path', path);
  assert.equal(code('PUT', '/observation/paused', 'stack'), 'surface_not_allowed');
  assert.ok(isExportPath('/trace/turns/t-1?with_text=1') && isExportPath('/memory/export?owner=own%3Aa%2Fb'));
  for (const path of ['/trace/turns/%2e%2e\\%2e%2e\\memory', '/memory', '/memory/export?owner=a&scope=all']) assert.ok(!isExportPath(path), path);

  for (const [method, route, field, purpose] of [
    ['POST', '/sessions', 'cwd', 'session_cwd'], ['PUT', '/character/runtime', 'executable', 'runtime_executable'],
    ['PUT', '/character/runtime', 'workspace_dir', 'session_cwd'], ['POST', '/agent/scopes', 'output_root', 'scope_output'],
    ['POST', '/voice/base/import', 'folder', 'voice_base'], ['POST', '/voice/models/import', 'path', 'voice_model'],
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
    assert.equal(codeOf(await call('agentd.request', 'POST', '/schedules', {}, headers)), 'invalid_headers');
  }
  assert.equal(keys.length, count);
});

test('a pasted image sent long after its paste stays as long after its sending as agentd may read it, then goes', async (t) => {
  const dir = scratch(t), page = new PageSession(() => {});
  const [pasted] = await adoptPasted([{ type: 'image/png', data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer }], page, join(dir, 'pasted'));
  const entry = page.picked.get(pasted!.handle)!, pastedAt = (Date.now() - PASTED_KEEP_MS + 3600_000) / 1000;
  utimesSync(entry.path, pastedAt, pastedAt);
  entry.purpose = 'session_cwd';
  await caller(opsContext(dir, { agentd: fakeAgentd(() => ({ status: 201 })) }), page)('agentd.request', 'POST', '/sessions', { cwd: { handle: pasted!.handle } });
  dropOldPasted(dir, Date.now() + 2 * 3600_000);
  assert.ok(existsSync(entry.path));
  dropOldPasted(dir, Date.now() + PASTED_KEEP_MS + 60_000);
  assert.ok(!existsSync(entry.path));
});

test('a decision agentd wants confirmed goes out confirmed only after a yes; a click on the card stands for a workspace write, never for a dangerous one', async (t) => {
  const dir = scratch(t), sent: Record<string, string>[] = [], asked: string[] = [];
  let yes = false, ask = { kind: 'dangerous', summary: 'rm -rf build' };
  const agentd = fakeAgentd((_m, _p, _b, extra) => {
    sent.push(extra);
    return extra['X-Surface'] === 'main' || extra['X-Native-Confirmed'] === '1' ? { status: 200 } : { status: 428, body: { error: 'confirm_required', confirm: ask } };
  });
  const decide = async (gestured: boolean) => {
    sent.length = asked.length = 0;
    const reply = await caller(opsContext(dir, { surface: 'stack', agentd, confirm: async (text) => { asked.push(text); return yes; }, gestured: () => gestured }))(
      'agentd.request', 'POST', '/approvals/ab12/decision', { decision: 'allow', generation: 4 });
    return [codeOf(reply), asked.length, sent.length];
  };
  assert.deepEqual(await decide(true), ['declined', 1, 1]);
  assert.ok(asked[0]!.includes('rm -rf build'));
  yes = true;
  assert.deepEqual(await decide(false), [undefined, 1, 2]);
  ask = { kind: 'workspace_write', summary: 'fix' };
  assert.deepEqual(await decide(true), [undefined, 0, 2]);
  yes = false;
  assert.deepEqual(await decide(false), ['declined', 1, 1]);
  ask = { kind: 'unknown', summary: '' };
  assert.deepEqual((await decide(true)).slice(1), [0, 1], 'a confirmation the shell cannot word is no question');
});

test('a page\'s delete of all data and an export with the text ask first; an export serves memory and turns only', async (t) => {
  const sent: string[] = [], call = caller(opsContext(scratch(t), { confirm: async () => false, agentd: fakeAgentd((_m, path) => { sent.push(path); return { status: 200 }; }),
    dialog: { pickFile: async () => null, pickFolder: async () => null, saveFile: async () => true } }));
  assert.equal(codeOf(await call('agentd.request', 'POST', '/reset', { confirm: 'delete all local data' })), 'declined');
  assert.equal(await call('files.saveAgentdExport', { path: '/trace/turns/t-1?with_text=1' }), false);
  assert.equal(await call('files.saveAgentdExport', { path: '/state' }), 'invalid_args');
  assert.equal(await call('files.saveAgentdExport', { path: '/memory/export' }), true);
  assert.deepEqual(sent, ['/memory/export']);
});

test('a native confirmation closes, unconfirmed, when its approval ends elsewhere, is up once, and asks no more after that', async (t) => {
  const sent: string[] = [], dialogs: AbortSignal[] = [];
  const agentd = fakeAgentd((_m, path, _b, extra) => {
    if (extra['X-Native-Confirmed'] === '1') sent.push(path);
    return { status: 428, body: { error: 'confirm_required', confirm: { kind: 'dangerous', summary: 'x' } } };
  });
  // Worst case: a dialog closed by its signal reads as a yes.
  const call = caller(opsContext(scratch(t), { surface: 'stack', agentd, confirm: (_text, signal) => new Promise<boolean>((resolve) => {
    dialogs.push(signal!);
    signal!.addEventListener('abort', () => resolve(true));
  }) }));
  const feed = (event: string, data: Record<string, unknown>) => closeEndedApproval({ event, id: null, data: JSON.stringify(data) });
  const interaction = 'c'.repeat(32);
  for (const [path, body, event, open, ended] of [
    ['/approvals/cd34/decision', { decision: 'allow', generation: 4 }, 'approval', { action: 'opened', request_id: 'cd34' }, { action: 'retired', request_id: 'cd34' }],
    [`/agent/interactions/${interaction}/answer`, { answers: { q: ['allow'] } }, 'agent_interaction',
      { kind: 'approval', state: 'pending', request_id: interaction }, { kind: 'approval', state: 'answered', request_id: interaction }],
  ] as const) {
    dialogs.length = 0;
    const decide = () => call('agentd.request', 'POST', path, body);
    const first = decide();
    assert.ok(await until(2, () => dialogs.length === 1));
    assert.equal(codeOf(await decide()), 'declined', 'its dialog is up');
    feed(event, open);
    feed(event, { ...ended, request_id: 'ffff' });
    assert.equal(dialogs[0]!.aborted, false, 'another approval');
    feed(event, ended);
    assert.equal(codeOf(await first), 'declined');
    assert.equal(codeOf(await decide()), 'declined');
    assert.equal(dialogs.length, 1);
  }
  assert.deepEqual(sent, []);
});

test('复制诊断信息 holds states and error codes, no title, path or message', async (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, 'logs', 'crashes', 'new'), { recursive: true });
  writeFileSync(join(dir, 'logs', 'crashes', 'new', '7f3a.dmp'), '秘密');
  writeFileSync(join(dir, 'logs', 'error.jsonl'), `${JSON.stringify({ t: '2026-12-03T10:00:00.000+08:00', component: 'host', code: 'host_exit',
    message: 'Uncaught 秘密', detail: '/Users/u/秘密.txt', count: 2 })}\nnot json 秘密\n`);
  writeFileSync(join(dir, 'logs', 'companion.log'), 'open /Users/u/秘密.txt failed\n');
  let copied = '';
  await caller(opsContext(dir, { clipboard: { writeText: (text) => { copied = text; } }, supervisor: { state: () => ({ kind: 'running' }), pid: () => 1,
    restartSoon: () => {}, restart: () => {}, avatar: () => ({ kind: 'failed', reason: '打开 秘密.txt 失败', code: 'host_exit', detail: '秘密' }) } }))('app.action', 'copy_diagnostics');
  assert.match(copied, /failed\(host_exit\)[^]*host host_exit ×2[^]*\n7f3a\.dmp$/);
  assert.doesNotMatch(copied, /秘密|Uncaught|\/Users/);
});

test('settings.save writes only what changed, says what was not applied, and a failed save blocks no later one', async (t) => {
  const dir = scratch(t, { python: '/usr/bin/python3', plugins: { voice: false }, settings_defaulted: true });
  const hotkeys: string[][] = [];
  let login = false;
  const save = ((call) => (changes: unknown) => call('settings.save', changes))(caller(opsContext(dir, {
    saved: { fps: () => {}, hotkey: (...a) => { hotkeys.push(a); }, touch: () => { throw new Error('touch port broke'); } },
    loginItem: { enabled: () => login, set: (on) => { if (on) login = on; } } })));
  assert.equal(await save({ 'beh.pat': false }), 'failed');
  assert.deepEqual(await save({ mute: true, login: true, 'plugins.daily_brief': true, hk_quick: '⌃⌥K' }), { restart: 'backend', notApplied: [] });
  assert.deepEqual([login, hotkeys], [true, [['hotkey_quick_input', 'control+option+k']]]);
  assert.deepEqual(await save({ login: false }), { restart: 'none', notApplied: ['login'] });
  for (const bad of [{ python: '/x' }, { appTheme: 'nope' }, { hk_quick: '⌃⌥H' }]) {
    const reply = await save(bad) as { error: string; message: string };
    assert.deepEqual([reply.error, typeof reply.message], ['refused', 'string']);
  }
  const { python, mute, plugins, settings_defaulted } = configOf(dir);
  assert.deepEqual([python, mute, plugins, settings_defaulted], ['/usr/bin/python3', true, { voice: false, daily_brief: true }, true]);
  // The mark keeps agentd from deleting shared data for a switch she never set.
  await save({ web: true });
  assert.ok(!('settings_defaulted' in configOf(dir)));
  // The temporary file config.json is written through cannot be made.
  const tmp = join(dir, `config.json.${process.pid}.tmp`);
  mkdirSync(tmp);
  assert.equal(errorOf(await save({ mute: false })), 'write_failed');
  rmSync(tmp, { recursive: true });
  writeFileSync(join(dir, 'config.json'), 'not json');
  assert.equal(errorOf(await save({ mute: false })), 'config_unreadable');
  assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), 'not json');
});

/** What agentd takes from config.json only at a change notice or a start. */
const SAVED_LIVE = [...readFileSync(new URL('../../../agent/agentd/daemon/switches.py', import.meta.url), 'utf8')
  .match(/^SAVED_LIVE = \(([^)]*)\)/m)![1]!.matchAll(/"(\w+)"/g)].map((m) => m[1]!);

test('each saved switch reaches the running agentd and renderer, or the save says it was not applied', async (t) => {
  for (const [platform, row] of [...ROWS.map((r) => ['mac', r] as const), ['windows', ROWS.find((r) => r.id === 'capHide')!] as const]) {
    const now = current({}, null, platform).values[row.key];
    const value = row.kind === 'toggle' ? !now : row.kind === 'slider' ? (now === row.min ? row.max : row.min)
      : row.kind === 'choice' || row.kind === 'dropdown' ? row.options.find((o) => o !== now) : undefined;
    if (value === undefined || row.id === 'login') continue;
    const dir = scratch(t), heard: string[] = [];
    let status = 200;
    const save = async (v: unknown) => {
      heard.length = 0;
      return await caller(opsContext(dir, { platform, agentd: fakeAgentd((_m, path) => { heard.push(path); return { status }; }),
        saved: { fps: () => {}, hotkey: () => {}, renderLive: () => { heard.push('render'); } },
        supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, avatar: () => ({ kind: 'running' }), restart: () => {},
          restartSoon: () => { heard.push('agentd'); }, restartAvatar: () => { heard.push('render'); } } }))('settings.save', { [row.id]: v }) as { notApplied: string[] };
    };
    const drawn = JSON.stringify(liveRenderPayload({}, shellPlatform()));
    assert.deepEqual((await save(value)).notApplied, [], row.id);
    const agentd = SAVED_LIVE.includes(row.key) || row.id.startsWith('plugins.');
    if (agentd) assert.ok(heard.includes('/settings/changed') || heard.includes('agentd'), row.id);
    if (row.restart === 'avatar' || (platform === 'windows' && row.id === 'capHide') || JSON.stringify(liveRenderPayload(configOf(dir), shellPlatform())) !== drawn) {
      assert.ok(heard.includes('render'), `${platform} ${row.id}`);
    }
    assert.equal(settingValues(configOf(dir))[row.key], value, row.id);
    status = 500;
    const { notApplied } = await save(now);
    if (heard.some((h) => h.startsWith('/'))) assert.deepEqual(notApplied, [row.id]);
    // Turned off, a sharing switch has agentd delete what it kept.
    if (['web', 'wintext', 'typing', 'sessions', 'shot', 'bgshot'].includes(row.id) && now === true) assert.ok(heard.includes('/context/privacy/sync'));
  }
});

test('the renderer hears a saved sound output at once', async (t) => {
  let told = 0;
  const call = caller(opsContext(scratch(t), { saved: { fps: () => {}, hotkey: () => {}, soundOutput: () => { told += 1; } } }));
  await call('settings.save', { soundOutput: 'pods' });
  assert.equal(told, 1);
});

test('a helper that does not answer leaves the devices and grants unknown, not empty', async (t) => {
  const call = caller(opsContext(scratch(t), { helper: { request: async () => ({ ok: false, error: { code: 'internal', message: 'down' } }) } }));
  for (const op of ['settings.speakers', 'settings.microphones', 'permissions.status']) assert.equal(await call(op), 'unavailable', op);
});

const RUNS = { mode: 'ssh', url: 'http://127.0.0.1:9880', ssh_host: 'gpu-box', start_script: '/opt/ensure.sh' };
const LOCAL = { mode: 'local', url: 'http://127.0.0.1:9880', command: ['/bin/sh', '-c', 'x'], cwd: '/srv' };

test('services.save asks before a new script, command or folder runs; a no, a bad host or an unreadable file writes and starts nothing', async (t) => {
  const dir = scratch(t), path = join(dir, 'config.json'), asked: string[] = [], started: string[] = [];
  let answer = false, meanwhile = JSON.stringify({ mute: true, services: { motion: { mode: 'url', url: 'http://gpu:48830' } } });
  const done = async () => ({ ok: true as const, line: null });
  const call = caller(opsContext(dir, { confirm: async (text) => { asked.push(text); if (answer) writeFileSync(path, meanwhile); return answer; },
    services: { view: () => ({ mode: 'off', state: null, pid: null, detail: null, reachable: null }), start: done, stop: done, restart: done, saved: (id) => { started.push(id); } } }));
  const save = async (record: object) => errorOf(await call('services.save', 'tts', record));
  assert.equal(await save({ ...RUNS, ssh_host: '-oProxyCommand=touch x' }), 'invalid_record');
  assert.equal(await save(RUNS), 'declined');
  assert.equal(await save(LOCAL), 'declined');
  assert.ok(asked[0]!.includes('/opt/ensure.sh') && asked[0]!.includes('gpu-box') && asked[1]!.includes('/bin/sh -c x') && asked[1]!.includes('/srv'));
  assert.deepEqual([configOf(dir), started], [{}, []]);

  answer = true;
  assert.equal(await save(LOCAL), undefined);
  const { mute, services } = configOf(dir) as { mute: boolean; services: Record<string, { command?: string[] }> };
  assert.deepEqual([mute, services.tts!.command, Object.keys(services).sort(), started], [true, LOCAL.command, ['motion', 'tts'], ['tts']], 'config.json as it is once she said yes');
  answer = false;
  assert.equal(await save(LOCAL), undefined, 'unchanged');
  for (const changed of [{ ...LOCAL, command: ['/bin/sh', '-c', 'y'] }, { ...LOCAL, cwd: '/tmp' }, RUNS]) assert.equal(await save(changed), 'declined');
  answer = true;
  assert.equal(await save(RUNS), undefined);
  answer = false;
  assert.equal(await save({ ...RUNS, ssh_host: 'other' }), 'declined');
  answer = true;
  meanwhile = 'not json';
  assert.equal(await save(LOCAL), 'config_unreadable');
  assert.equal(readFileSync(path, 'utf8'), 'not json');
});

test('a voice service at another address loses the token installed for the old one, its own only; when either file cannot change, neither does', async (t) => {
  const url = 'http://127.0.0.1:19888', other = 'https://gpu-box:19888', ids = ['tts', 'tts_api', 'tts_openai', 'tts_breeze'];
  for (const id of ids) {
    const dir = scratch(t, { services: { [id]: { mode: 'url', url } } }), path = join(dir, 'config.json');
    const token = (of: string) => join(dir, `${of}-token.ref`);
    const call = caller(opsContext(dir));
    for (const [record, cleared] of [[{ mode: 'url', url: `${url}/v2` }, false], [{ mode: 'url', url: other }, true], [{ mode: 'ssh', url, ssh_host: 'a' }, true],
      [{ mode: 'ssh', url, ssh_host: 'b' }, true], [{ mode: 'local', url, command: ['serve'] }, true], [{ mode: 'url', url }, true], [{ mode: 'off', url }, true],
      [{ mode: 'url', url }, false]] as const) {
      for (const of of ids) writeFileSync(token(of), of);
      assert.deepEqual(await call('services.save', id, record), { ok: true, ...(cleared && { ttsTokenCleared: true }) }, JSON.stringify(record));
      assert.deepEqual(ids.filter((of) => !existsSync(token(of))), cleared ? [id] : []);
    }
    const before = configOf(dir), written = statSync(path).ino;
    rmSync(join(dir, `${id}-token.revoked`));
    // The temporary file config.json is written through cannot be made.
    mkdirSync(`${path}.${process.pid}.tmp`);
    assert.equal(errorOf(await call('services.save', id, { mode: 'url', url: other })), 'write_failed');
    rmSync(`${path}.${process.pid}.tmp`, { recursive: true });
    mkdirSync(join(dir, `${id}-token.revoked`, 'x'), { recursive: true });
    assert.equal(errorOf(await call('services.save', id, { mode: 'url', url: other })), 'token_not_cleared');
    assert.deepEqual([configOf(dir), statSync(path).ino, readFileSync(token(id), 'utf8')], [before, written, id]);
  }
});

test('settings.wipeLocalData empties the logs and pasted files once agentd reset, keeps config.json, and clears a stopped agentd offline', async (t) => {
  for (const [kind, ok, expected] of [
    ['running', true, ['POST /reset']], ['portInUse', true, ['POST /reset']], ['running', false, ['POST /reset']],
    ['failed', true, ['stop', 'reset', 'start log=0']], ['backoff', false, ['stop', 'reset', 'start log=6']],
  ] as const) {
    const dir = scratch(t, { mute: true }), calls: string[] = [], log = join(dir, 'logs', 'ui.log'), pasted = join(dir, 'pasted', 'private.png'),
      dump = join(dir, 'logs', 'crashes', 'a.dmp');
    for (const f of [log, pasted, dump]) {
      mkdirSync(join(f, '..'));
      writeFileSync(f, 'error\n');
    }
    const reply = await caller(opsContext(dir, {
      agentd: fakeAgentd((method, path) => { calls.push(`${method} ${path}`); return ok ? { status: 200 } : { status: 500, body: { error: 'reset_failed' } }; }),
      supervisor: { state: () => ({ kind }) as never, pid: () => undefined, restart: () => {}, restartSoon: () => {}, avatar: () => ({ kind: 'stopped' }),
        whileStopped: async (work) => {
          calls.push('stop');
          try {
            return await work();
          } finally {
            calls.push(`start log=${statSync(log).size}`);
          }
        },
        resetLocalData: async () => { calls.push('reset'); return ok ? { status: 0, last: '{}', stderr: '' } : { status: 1, last: '{"error":"reset_failed"}', stderr: '' }; } },
    }))('settings.wipeLocalData');
    assert.deepEqual([reply, calls], [ok ? null : 'reset_failed', expected], kind);
    assert.deepEqual([statSync(log).size, existsSync(pasted), existsSync(dump), configOf(dir)], [ok ? 0 : 6, !ok, !ok, { mute: true }], kind);
  }
});

test('settings.wipeLocalData empties no file a link in the logs folder points to', { skip: process.platform === 'win32' }, async (t) => {
  const dir = scratch(t), kept = join(dir, 'mine.txt');
  writeFileSync(kept, 'mine');
  mkdirSync(join(dir, 'logs'));
  symlinkSync(kept, join(dir, 'logs', 'link.log'));
  assert.equal(await caller(opsContext(dir, { agentd: fakeAgentd(() => ({ status: 200 })),
    supervisor: { state: () => ({ kind: 'running' }) as never, pid: () => undefined, restart: () => {}, restartSoon: () => {}, avatar: () => ({ kind: 'stopped' }) } }))('settings.wipeLocalData'), null);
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

test('a jump to a tmux session switches the client the user looks at', { skip: process.platform === 'win32' }, async (t) => {
  const ran: string[][] = [];
  const clients = ' 11 300\n/dev/ttys001 12 200\n/dev/ttys002 13 100\n';
  assert.equal(await jumpTo(t, { tmux_socket: '/tmp/s', tmux_pane: '%1' }, {
    commands: { executable: (paths) => paths[0]!, run: async (_file, args) => { ran.push(args); return { ok: true, stdout: clients }; } },
    helper: { request: async (_op: string, p: { pid: number }) => ({ ok: true, result: { activated: p.pid === 12 } }) } as unknown as OpsContext['helper'],
  }), null);
  assert.deepEqual(ran[1]!.slice(2), ['switch-client', '-c', '/dev/ttys001', '-t', '%1']);
});

test('a jump starts no closed terminal, and a terminal command that hangs ends', async (t) => {
  const asked: string[] = [];
  await jumpTo(t, { term_program: 'iTerm.app', tty: '/dev/ttys001' }, { helper: { request: async (op: string) => {
    asked.push(op);
    return { ok: true, result: { apps: [], focused: true } };
  } } as unknown as OpsContext['helper'] });
  assert.deepEqual(asked, ['apps.running']);
  assert.equal((await systemCommands.run(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], 200)).ok, false);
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
  assert.deepEqual(await call('settings.previewDestructive', 'web'), { total: 3, counts: { a: 1, b: 2 } });
  assert.deepEqual(sent, [{ revoke: ['page_text'], dry_run: true }]);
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

test('open.artifact opens a document, never a program, an alias or, on Windows, another machine\'s file', async (t) => {
  const dir = scratch(t), opened: string[] = [];
  const call = caller(opsContext(dir, { shell: { openExternal: async () => {}, openPath: async (p) => { opened.push(p); return ''; }, showItemInFolder: () => {} } }));
  const file = (name: string, mode = 0o600) => { writeFileSync(join(dir, name), 'x', { mode }); return join(dir, name); };
  assert.equal(await call('open.artifact', file('doc.md')), null);
  assert.equal(await call('open.artifact', file('run.command')), 'failed');
  if (process.platform !== 'win32') {
    assert.equal(await call('open.artifact', file('run.txt', 0o700)), 'failed');
    symlinkSync(join(dir, 'doc.md'), join(dir, 'alias.md'));
    assert.equal(await call('open.artifact', join(dir, 'alias.md')), 'failed');
  }
  assert.equal(await call('open.url', 'file:///Applications/Calculator.app'), 'invalid_args');
  assert.equal(await call('open.revealInFinder', 'doc.md'), 'invalid_args');
  assert.equal(opened.length, 1);
  assert.ok(localPath('/Users/a/out.md', 'darwin') && localPath('C:\\Users\\a\\out.md', 'win32'));
  for (const bad of ['\\\\server\\share\\a.md', '//server/share/a.md', '\\\\?\\UNC\\server\\share\\a.md', 'C:a.md', 'C:\\a\\..\\b.md']) assert.ok(!localPath(bad, 'win32'), bad);
});
