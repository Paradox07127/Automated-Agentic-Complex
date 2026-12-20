import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { test } from 'node:test';
import {
  agentdArguments, agentdEnv, Backoff, type ChildState, controlEndpoint, crashState, HealthWatch, launchFailure, parseHealth,
  preflightFailure, stateText, systemProxyUrl,
} from '../src/common/agentd.ts';
import { parseConfig } from '../src/common/config.ts';
import { portOwners } from '../src/main/agentd/supervisor.ts';
import { RuntimeCoordinator, runtimeJson, type SlotState } from '../src/common/runtime.ts';
import { processState, slotText } from '../src/main/ops/supervisor.ts';
import { lsofPids, netstatListeners, portOwnersCommand, pythonFlags } from '../src/main/platform/index.ts';

const config = (o: Record<string, unknown> = {}) => parseConfig(JSON.stringify({
  agentd_dir: '/a/agentd', python: '/a/python', agentd_port: 48810, characters: [{ id: 'aster', name: '示例甲', avatar_app: '/A.app' }], support_dir: '/s',
  agentd_state_dir: '/st', ...o,
}), { supportDir: '/support', agentdStateDir: '/state', catalog: () => null });

test('backoff waits 1, 2, 4, 8 s and fails at the fifth crash within 300 s', () => {
  let now = 1000;
  const b = new Backoff(() => now);
  const states: ChildState[] = [];
  for (let i = 0; i < 5; i++) {
    b.recordStart();
    now += 2;
    states.push(crashState(b.recordCrash()));
  }
  assert.deepEqual(states.map(stateText), ['backoff(1)', 'backoff(2)', 'backoff(4)', 'backoff(8)', 'failed(300 秒内崩溃 5 次)']);
  assert.equal(processState(states[4]!, undefined).state, 'failed(300 秒内崩溃 5 次)');
  assert.deepEqual([1, 2, 3, 4, 5, 6, 9].map(Backoff.delay), [1, 2, 4, 8, 16, 30, 30]);
});

test('the crash loop stays failed(crash_loop) and carries the time of its next try, 60 s on', () => {
  const before = Date.now();
  const state = crashState('tripped', { code: 'agentd_exit', detail: 'x' });
  const after = Date.now();
  assert.equal(stateText(state), 'failed(300 秒内崩溃 5 次)');
  assert.equal(state.kind === 'failed' && state.code, 'crash_loop');
  const at = state.kind === 'failed' ? state.retryAt : undefined;
  assert.ok(at !== undefined && at >= before + 60_000 && at <= after + 60_000, JSON.stringify(state));
});

test('a run of 60 s restarts the delays at 1 s, and crashes older than 300 s no longer count', () => {
  let now = 0;
  const b = new Backoff(() => now);
  b.recordStart(); now += 1;
  assert.deepEqual(b.recordCrash(), { retry: 1 });
  b.recordStart(); now += 1;
  assert.deepEqual(b.recordCrash(), { retry: 2 });
  b.recordStart(); now += 60;
  assert.deepEqual(b.recordCrash(), { retry: 1 });
  now += 300;
  for (const delay of [2, 4, 8, 16]) {
    b.recordStart(); now += 1;
    assert.deepEqual(b.recordCrash(), { retry: delay });
  }
  assert.equal(b.recordCrash(), 'tripped');
  b.reset();
  assert.deepEqual(b.recordCrash(), { retry: 1 });
});

test('/health replies: ok is ready, starting carries the stage, anything else is unreachable', () => {
  assert.deepEqual(parseHealth({ status: 'ok', degraded: ['observations'], c6_contract: 'v1' }),
    { kind: 'ready', degraded: ['observations'], c6Contract: 'v1' });
  assert.deepEqual(parseHealth({ status: 'ok' }), { kind: 'ready', degraded: [] });
  assert.deepEqual(parseHealth({ status: 'starting', stage: 'storage', degraded: [] }), { kind: 'starting', stage: 'storage', degraded: [] });
  for (const body of [null, [], 'ok', { status: 'down' }]) assert.deepEqual(parseHealth(body), { kind: 'unreachable' });
});

test('the health watch: ready ends it, a new stage is reported once, 15 s silent or 90 s not ready kills', () => {
  const starting = (stage: string) => ({ kind: 'starting' as const, stage, degraded: [] });
  const w = new HealthWatch(0);
  assert.deepEqual(w.observe({ kind: 'unreachable' }, 1), { action: 'wait' });
  assert.deepEqual(w.observe(starting('init'), 2), { action: 'wait', stage: 'init' });
  assert.deepEqual(w.observe(starting('init'), 3), { action: 'wait' });
  assert.deepEqual(w.observe(starting('storage'), 4), { action: 'wait', stage: 'storage' });
  assert.deepEqual(w.observe({ kind: 'unreachable' }, 18.9), { action: 'wait' });
  assert.deepEqual(w.observe({ kind: 'unreachable' }, 19), { action: 'kill', reason: 'no_health_answer' });
  const slow = new HealthWatch(0);
  for (let t = 10; t < 90; t += 10) assert.equal(slow.observe(starting('memory'), t).action, 'wait');
  assert.deepEqual(slow.observe(starting('memory'), 90), { action: 'kill', reason: 'not_ready' });
  assert.deepEqual(new HealthWatch(0).observe({ kind: 'ready', degraded: [] }, 100), { action: 'ready' });
});

test('desktop.onState\'s agentd pip carries each state and the backoff seconds', () => {
  const pips = ([{ kind: 'stopped' }, { kind: 'starting' }, { kind: 'running' }, { kind: 'backoff', seconds: 4 }, { kind: 'portInUse' },
    { kind: 'failed', reason: '缺少 agentd 组件' }] as ChildState[]).map((s) => processState(s, undefined));
  assert.deepEqual(pips.map((p) => p.state), ['stopped', 'starting', 'running', 'backoff(4)', 'portInUse', 'failed(缺少 agentd 组件)']);
  assert.deepEqual(pips.map((p) => p.backoff), [null, null, null, 4, null, null]);
});

test('every state slotText writes is one web/src/bridge/protocol.ts ProcessStateText names', () => {
  const source = readFileSync(new URL('../../../web/src/bridge/protocol.ts', import.meta.url), 'utf8');
  const union = /export type ProcessStateText = (.+);/.exec(source)?.[1];
  assert.ok(union, 'protocol.ts declares ProcessStateText on one line');
  const pattern = new RegExp(`^(?:${union.split(' | ').map((t) => t.slice(1, -1)
    .replace(/[()]/g, '\\$&').replace('${number}', '\\d+(?:\\.\\d+)?').replace('${string}', '.*')).join('|')})$`, 's');
  const states: Record<SlotState['kind'], SlotState> = {
    stopped: { kind: 'stopped' }, starting: { kind: 'starting' }, running: { kind: 'running' }, portInUse: { kind: 'portInUse' },
    backoff: { kind: 'backoff', seconds: 4 }, failed: { kind: 'failed', reason: '缺少 agentd 组件' }, external: { kind: 'external' },
  };
  for (const state of Object.values(states)) assert.match(slotText(state), pattern);
  assert.doesNotMatch('port_in_use', pattern);
});

test('supervisor.state and app.runtime carry a backoff or failure\'s code and detail, null for none', () => {
  const caused = [{ kind: 'running' }, { kind: 'backoff', seconds: 2, code: 'agentd_exit', detail: 'KeyError: x' },
    { kind: 'failed', reason: '载入失败', code: 'pack_frame_missing' }] as ChildState[];
  assert.deepEqual(caused.map((s) => processState(s, undefined)).map((p) => [p.code, p.detail]),
    [[null, null], ['agentd_exit', 'KeyError: x'], ['pack_frame_missing', null]]);
  const c = new RuntimeCoordinator(() => 0);
  c.send({ kind: 'child', name: 'avatar', state: caused[1]!, pid: null });
  assert.deepEqual([runtimeJson(c.snapshot).processes.avatar.code, runtimeJson(c.snapshot).processes.avatar.detail], ['agentd_exit', 'KeyError: x']);
});

test('missing components and a missing library fail before launch', () => {
  assert.equal(preflightFailure(config()), null);
  assert.deepEqual(preflightFailure(config({ missing_components: { 'runtime.python': 'componentMissing' } })),
    { kind: 'failed', reason: '缺少 runtime.python 组件' });
  assert.deepEqual(preflightFailure(config({ missing_components: { 'runtime.python': 'x', agentd: 'requirementUnmet' } })),
    { kind: 'failed', reason: '缺少 agentd 组件' });
  assert.deepEqual(preflightFailure(config({ character_library_missing: ['agentd', 'characters.aster'] })),
    { kind: 'failed', reason: '未找到角色库：缺少 agentd characters.aster 组件' });
  assert.equal(launchFailure('ENOENT', '/p'), '未找到可执行程序：/p');
  assert.equal(launchFailure('EACCES', '/p'), '缺少运行权限：/p');
  assert.equal(launchFailure('EIO', '/p'), '无法启动程序：/p');
});

test('the agentd command line: the launcher\'s flags, then config.json\'s settings as C9 flags', () => {
  const ctx = { launcherScript: '/r/agentd_launcher.py', parentPid: 42, character: 'aster', privacyConfigPath: '/s/config.json', uid: 501 };
  /** `want` stands in `args` as consecutive items. */
  const has = (args: string[], ...want: string[]) => assert.ok(` ${args.join(' ')} `.includes(` ${want.join(' ')} `), `${want.join(' ')} in ${args.join(' ')}`);
  const base = agentdArguments(config(), ctx);
  assert.deepEqual(base.slice(0, base.indexOf('--') + 2), ['/r/agentd_launcher.py', '--agentd-dir', '/a/agentd', '--parent-pid', '42', '--', '--no-exit-with-parent']);
  for (const pair of [['--port', '48810'], ['--state-dir', '/st'], ['--character', 'aster'],
    ['--component-store', '/st/components'], ['--privacy-config', '/s/config.json'], ['--plugin-on', 'light_ai'],
    ['--plugin-on', 'voice'], ['--plugin-off', 'computer_use'], ['--voice-provider', 'breeze_cpp'], ['--tts-token-file', '/s/tts-token'],
    ['--bin-dir', '/s/bin']]) has(base, ...pair);
  // The directory supervisor.ts writes the agentic-complex launcher into, so agentd recognizes MCP entries that run it.
  has(agentdArguments(config({ support_dir: 'C:\\Users\\A\\Agentic Complex' }), { ...ctx, platform: 'windows' }),
    '--bin-dir', 'C:\\Users\\A\\Agentic Complex\\bin');
  has(agentdArguments(config({ voice_provider: 'gsv_remote' }), ctx), '--voice-provider', 'gsv_remote');
  has(base, '--gsv-variant', 'v5turbo');
  has(agentdArguments(config({ gsv_variant: 'v5dev' }), ctx), '--gsv-variant', 'v5dev');
  assert.ok(!base.includes('--computer-control-socket'));
  // Her reading desktop tools go through the same socket with screen reading alone.
  has(agentdArguments(config({ plugins: { screen_reading: true } }), ctx), '--computer-control-socket', '/s/run/computer-control.sock');
  assert.ok(!base.includes('--ui-language'));
  has(agentdArguments(config(), { ...ctx, uiLanguage: 'ja' }), '--ui-language', 'ja');
  const all = agentdArguments(config({
    character_catalog: null, harness_sites: { 'harness.pi': '/pi' }, plugins: { computer_use: true }, share_page_text: true,
    share_window_text: true, share_typed_text: true, share_agent_sessions: false, share_screenshots: true,
    redact_sensitive: false, proactive_speech: false, mute: true, voice_provider: 'gsv_remote',
    services: { tts: { mode: 'ssh', url: 'http://127.0.0.1:9888', ssh_host: 'gpu', start_script: '/e.sh' },
      motion: { mode: 'url', url: 'http://gpu:48830', ssh_host: 'gpu', start_script: '/m.sh' },
      llm: { mode: 'local', url: 'http://127.0.0.1:11434/v1', command: ['ollama', 'serve'], start_script: '/l.sh' } },
    interaction_preset: 'quiet', voice_volume: 0.35, dev_resources: '/dev', agentd_state_dir: '/state/agentd',
    components_index: 'http://127.0.0.1:8000/components-index.json',
  }), { ...ctx, character: '', privacyConfigPath: undefined, componentIndex: 'https://example.test/components-index.json' });
  for (const want of [['--agentd-dir', '/dev/runtime/agentd'], ['--state-dir', '/state/agentd'],
    ['--harness-site', 'harness.pi=/pi'], ['--component-store', '/state/components', '--component-index', 'http://127.0.0.1:8000/components-index.json'],
    ['--plugin-on', 'computer_use'], ['--computer-control-socket', '/s/run/computer-control.sock'],
    ['--tts-url', 'http://127.0.0.1:9888', '--tts-ssh-host', 'gpu', '--tts-ensure-host', 'gpu', '--tts-ensure-script', '/e.sh'],
    ['--motion-url', 'http://gpu:48830'], ['--llm-url', 'http://127.0.0.1:11434/v1']]) has(all, ...want);
  for (const absent of ['--character', '--privacy-config', '--motion-ssh-host']) assert.ok(!all.includes(absent), absent);
  // agentd reads its own settings from config.json.
  for (const absent of ['--interaction-preset', '--mute', '--voice-volume', '--no-proactive', '--no-redact', '--share-page-text',
    '--share-window-text', '--share-typed-text', '--share-agent-sessions', '--share-screenshots']) assert.ok(!all.includes(absent), absent);
  // A packaged build's index stands without components_index.
  has(agentdArguments(config(), { ...ctx, componentIndex: 'https://example.test/components-index.json' }),
    '--component-store', '/st/components', '--component-index', 'https://example.test/components-index.json');
  has(agentdArguments(config({ services: { motion: { mode: 'ssh', url: 'http://127.0.0.1:48830', ssh_host: 'gpu' } } }), ctx),
    '--motion-url', 'http://127.0.0.1:48830', '--motion-ssh-host', 'gpu');
});

test('of the four voice records agentd gets only the one voice_provider speaks through, and every token file', () => {
  const ctx = { launcherScript: '/r/agentd_launcher.py', parentPid: 42, character: 'aster', uid: 501 };
  const services = { tts: { mode: 'url', url: 'http://192.168.1.20:9888' },
    tts_api: { mode: 'ssh', url: 'http://127.0.0.1:9880', ssh_host: 'gpu', start_script: '/g.sh' },
    tts_openai: { mode: 'url', url: 'https://speech.example.com/v1' }, tts_breeze: { mode: 'url', url: 'http://127.0.0.1:8090' },
    motion: { mode: 'url', url: 'http://gpu:48830' } };
  const urls = (voice_provider: string) => agentdArguments(config({ voice_provider, services }), ctx).filter((a) => /^--[a-z_]+-url$/.test(a));
  assert.deepEqual(urls('gsv_cpp'), ['--motion-url']);
  assert.deepEqual(urls('gsv_api'), ['--tts_api-url', '--motion-url']);
  assert.deepEqual(urls('openai_speech'), ['--tts_openai-url', '--motion-url']);
  assert.deepEqual(urls('breeze_api'), ['--tts_breeze-url', '--motion-url']);
  assert.deepEqual(urls('breeze_cpp'), ['--motion-url']);
  assert.deepEqual(urls('gsv_remote'), ['--tts-url', '--motion-url']);
  const api = agentdArguments(config({ voice_provider: 'gsv_api', services }), ctx);
  const has = (args: string[], ...want: string[]) => assert.ok(` ${args.join(' ')} `.includes(` ${want.join(' ')} `), `${want.join(' ')} in ${args.join(' ')}`);
  has(api, '--tts_api-url', 'http://127.0.0.1:9880', '--tts_api-ssh-host', 'gpu', '--tts_api-ensure-host', 'gpu', '--tts_api-ensure-script', '/g.sh');
  for (const provider of ['gsv_cpp', 'breeze_cpp', 'breeze_api', 'gsv_api', 'openai_speech', 'gsv_remote']) {
    has(agentdArguments(config({ voice_provider: provider }), ctx),
      '--tts-token-file', '/s/tts-token', '--tts_api-token-file', '/s/tts_api-token', '--tts_openai-token-file', '/s/tts_openai-token',
      '--tts_breeze-token-file', '/s/tts_breeze-token');
  }
});

test('the system proxy goes to agentd as HTTP_PROXY and HTTPS_PROXY in place of any case of the inherited ones; loopback and the services\' hosts go direct', () => {
  const base = { PATH: '/bin', http_proxy: 'http://old:1', HTTPS_PROXY: 'http://old:2', no_proxy: '.corp', ALL_PROXY: 'socks5://old:3' };
  const caps = { OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '2' };
  // No system proxy: the inherited variables stay, as from a terminal.
  assert.deepEqual(agentdEnv(config(), base, ''), { ...base, ...caps });
  assert.deepEqual(agentdEnv(config(), base, 'http://proxy:7890'), {
    PATH: '/bin', ...caps, HTTP_PROXY: 'http://proxy:7890', HTTPS_PROXY: 'http://proxy:7890', NO_PROXY: '.corp,localhost,127.0.0.1,::1',
  });
  assert.deepEqual(agentdEnv(config(), base, 'socks5://127.0.0.1:1080'), {
    PATH: '/bin', ...caps, HTTP_PROXY: 'socks5://127.0.0.1:1080', HTTPS_PROXY: 'socks5://127.0.0.1:1080', NO_PROXY: '.corp,localhost,127.0.0.1,::1',
  });
  const services = { motion: { mode: 'url', url: 'http://gpu-box:48830' }, tts: { mode: 'ssh', url: 'http://127.0.0.1:9888', ssh_host: 'gpu' },
    llm: { mode: 'off', url: 'http://lan-llm:8000/v1' } };
  assert.deepEqual(agentdEnv(config({ services }), { PATH: '/bin', OPENBLAS_NUM_THREADS: '4' }, 'http://proxy:8080'),
    { PATH: '/bin', OPENBLAS_NUM_THREADS: '4', OMP_NUM_THREADS: '2', HTTP_PROXY: 'http://proxy:8080', HTTPS_PROXY: 'http://proxy:8080', NO_PROXY: 'localhost,127.0.0.1,::1,gpu-box' });
});

test('resolveProxy\'s answer is the URL of its first entry, none for DIRECT or nothing', () => {
  const cases = { 'DIRECT': '', '': '', 'PROXY proxy.corp:8080': 'http://proxy.corp:8080', 'HTTPS proxy.corp:443': 'https://proxy.corp:443',
    'SOCKS5 127.0.0.1:1080': 'socks5://127.0.0.1:1080', 'SOCKS 127.0.0.1:1080': 'socks5://127.0.0.1:1080',
    'PROXY 127.0.0.1:7890; SOCKS5 127.0.0.1:7891; DIRECT': 'http://127.0.0.1:7890', 'DIRECT; PROXY 127.0.0.1:7890': '' };
  assert.deepEqual(Object.fromEntries(Object.keys(cases).map((r) => [r, systemProxyUrl(r)])), cases);
});

test("the helper's control.listen and agentd get one endpoint: a socket in <support>/run on macOS, a pipe per support dir on Windows", () => {
  assert.equal(controlEndpoint('/s', 'mac', 501), '/s/run/computer-control.sock');
  const support = 'C:\\Users\\me\\AppData\\Roaming\\Agentic Complex';
  const win = controlEndpoint(support, 'windows', 0);
  assert.match(win, /^\\\\\.\\pipe\\agentic-complex-[0-9a-f]{16}-computer-control$/);
  assert.equal(controlEndpoint(support, 'windows', 0), win);
  assert.notEqual(controlEndpoint('C:\\Users\\you\\AppData\\Roaming\\Agentic Complex', 'windows', 0), win);
  const ctx = { launcherScript: 'C:\\r\\agentd_launcher.py', parentPid: 42, character: '', platform: 'windows' as const, uid: 0 };
  const args = agentdArguments(config({ support_dir: support, plugins: { computer_use: true } }), ctx);
  const at = args.indexOf('--computer-control-socket');
  assert.deepEqual(args.slice(at, at + 2), ['--computer-control-socket', win]);
});

test("the control socket of the default support dir of a 12-byte login name fits the helper's 103 bytes", () => {
  const support = '/Users/abcdefghijkl/Library/Application Support/local.agenticcomplex.companion';
  const path = controlEndpoint(support, 'mac', 501);
  assert.ok(Buffer.byteLength(path) <= 103, path);
  assert.match(path, /^\/tmp\/agentic-complex-501-[0-9a-f]{16}\/computer-control\.sock$/);
  const args = agentdArguments(config({ support_dir: support, plugins: { computer_use: true } }),
    { launcherScript: '/r/agentd_launcher.py', parentPid: 42, character: '', uid: 501 });
  const at = args.indexOf('--computer-control-socket');
  assert.deepEqual(args.slice(at, at + 2), ['--computer-control-socket', path]);
});

test('a packaged Windows app runs its plain python.exe with -I -B before the launcher; the macOS wrapper adds them itself', () => {
  assert.deepEqual([pythonFlags(true, 'windows'), pythonFlags(false, 'windows'), pythonFlags(true, 'mac')], [['-I', '-B'], [], []]);
  const ctx = { launcherScript: '/r/agentd_launcher.py', parentPid: 42, character: '', uid: 501 };
  assert.deepEqual(agentdArguments(config(), { ...ctx, pythonFlags: ['-I', '-B'] }).slice(0, 4), ['-I', '-B', '/r/agentd_launcher.py', '--agentd-dir']);
  assert.equal(agentdArguments(config(), ctx)[0], '/r/agentd_launcher.py');
});

test("the port's owners: lsof's p lines on macOS; on Windows netstat's TCP rows on that local port without a remote one", () => {
  assert.deepEqual(lsofPids('p812\nf9\np913\nf4\n'), [812, 913]);
  assert.deepEqual(lsofPids(''), []);
  const netstat = [
    '', 'Active Connections', '',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1060',
    '  TCP    127.0.0.1:49133        0.0.0.0:0              LISTENING       4120',
    '  TCP    127.0.0.1:49133        127.0.0.1:50212        ESTABLISHED     4120',
    '  TCP    127.0.0.1:50212        127.0.0.1:49133        ESTABLISHED     7788',
    '  TCP    127.0.0.1:491330       0.0.0.0:0              LISTENING       9001',
    '  TCP    127.0.0.1:49133        127.0.0.1:50300        TIME_WAIT       0',
    '  TCP    [::1]:49133            [::]:0                 侦听            5230',
    '  UDP    127.0.0.1:49133        *:*                                    6000',
  ].join('\r\n');
  assert.deepEqual(netstatListeners(netstat, 49133), [4120, 5230]);
  assert.deepEqual(netstatListeners(netstat, 49134), []);
  assert.deepEqual(portOwnersCommand(49133, 'darwin').args, ['-nP', '-iTCP:49133', '-sTCP:LISTEN', '-Fp']);
  const windows = portOwnersCommand(49133, 'win32', { SystemRoot: 'C:\\Windows' });
  assert.deepEqual([windows.file, windows.args], ['C:\\Windows\\System32\\netstat.exe', ['-a', '-n', '-o']]);
  assert.deepEqual(windows.pids(netstat), [4120, 5230]);
});

test('portOwners finds this process listening on a port', async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen({ host: '127.0.0.1', port: 0 }, resolve));
  try {
    const port = (server.address() as { port: number }).port;
    assert.ok((await portOwners(port)).includes(process.pid), `port ${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
