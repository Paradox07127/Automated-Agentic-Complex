import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentdArguments, agentdEnv, Backoff, type ChildState, contractFailure, controlEndpoint, crashState, HealthWatch, launchFailure,
  preflightFailure, stateText } from '../src/common/agentd.ts';
import { parseConfig } from '../src/common/config.ts';
import { processState } from '../src/main/ops/supervisor.ts';
import { netstatListeners, portOwnersCommand, pythonFlags } from '../src/main/platform/index.ts';

const config = (o: Record<string, unknown> = {}) => parseConfig(JSON.stringify({
  agentd_dir: '/a/agentd', python: '/a/python', agentd_port: 48810, characters: [{ id: 'aster', name: '示例甲', avatar_app: '/A.app' }], support_dir: '/s',
  agentd_state_dir: '/st', ...o,
}), { supportDir: '/support', agentdStateDir: '/state', catalog: () => null, platform: 'mac' });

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

test('a contract mismatch tells the user to reinstall in plain words; the versions go to the detail', () => {
  assert.equal(contractFailure('v1', '1'), null);
  assert.deepEqual(contractFailure('v2', '1'),
    { kind: 'failed', reason: '后台服务与当前应用的版本不一致，请重新安装应用', detail: 'c6_contract v2, host requires v1' });
  assert.deepEqual(contractFailure(undefined, '1'),
    { kind: 'failed', reason: '后台服务与当前应用的版本不一致，请重新安装应用', detail: 'c6_contract none, host requires v1' });
});

test('agentd connects only to the selected voice service and keeps each credential path separate', () => {
  const ctx = { launcherScript: '/r/agentd_launcher.py', parentPid: 42, character: 'aster', platform: 'mac' as const, uid: 501 };
  const services = { tts: { mode: 'url', url: 'http://192.168.1.20:9888' },
    tts_api: { mode: 'ssh', url: 'http://127.0.0.1:9880', ssh_host: 'gpu', start_script: '/g.sh' },
    tts_openai: { mode: 'url', url: 'https://speech.example.com/v1' }, tts_breeze: { mode: 'url', url: 'http://127.0.0.1:8090' },
    motion: { mode: 'url', url: 'http://gpu:48830' } };
  for (const [voice_provider, active] of [['gsv_cpp', null], ['breeze_cpp', null], ['gsv_api', 'tts_api'],
    ['openai_speech', 'tts_openai'], ['breeze_api', 'tts_breeze'], ['gsv_remote', 'tts']] as const) {
    const args = agentdArguments(config({ voice_provider, services }), ctx);
    const value = (key: string) => {
      const index = args.indexOf(key);
      assert.equal(index, args.lastIndexOf(key), key);
      return index < 0 ? undefined : args[index + 1];
    };
    assert.equal(value('--voice-provider'), voice_provider);
    assert.equal(value('--motion-url'), services.motion.url);
    for (const id of ['tts', 'tts_api', 'tts_openai', 'tts_breeze'] as const) {
      assert.equal(value('--' + id + '-url'), id === active ? services[id].url : undefined, voice_provider);
      assert.equal(value('--' + id + '-token-file'), '/s/' + id + '-token');
    }
    if (active === 'tts_api') {
      assert.equal(value('--tts_api-ssh-host'), 'gpu');
      assert.equal(value('--tts_api-ensure-host'), 'gpu');
      assert.equal(value('--tts_api-ensure-script'), '/g.sh');
    }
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

test('a packaged Windows app runs its plain python.exe with -I -B before the launcher; the macOS wrapper adds them itself; every Python runs in UTF-8 mode', () => {
  assert.deepEqual([pythonFlags(true, 'windows'), pythonFlags(false, 'windows'), pythonFlags(true, 'mac'), pythonFlags(false, 'mac')],
    [['-I', '-B', '-X', 'utf8'], ['-X', 'utf8'], ['-X', 'utf8'], ['-X', 'utf8']]);
  const ctx = { launcherScript: '/r/agentd_launcher.py', parentPid: 42, character: '', platform: 'mac' as const, uid: 501 };
  assert.deepEqual(agentdArguments(config(), { ...ctx, pythonFlags: ['-I', '-B'] }).slice(0, 4), ['-I', '-B', '/r/agentd_launcher.py', '--agentd-dir']);
  assert.equal(agentdArguments(config(), ctx)[0], '/r/agentd_launcher.py');
});

test("the port's owners: lsof's listeners on macOS; on Windows netstat's TCP rows on that local port without a remote one", () => {
  const lsof = portOwnersCommand(49133, 'darwin');
  assert.deepEqual(lsof.pids('p812\ncpython3\nu501\nf9\np913\ncssh\nu501\nf4\n'), [812, 913]);
  assert.deepEqual(lsof.pids(''), []);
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
  assert.deepEqual(lsof.args, ['-nP', '-iTCP:49133', '-sTCP:LISTEN', '-Fpcu']);
  const windows = portOwnersCommand(49133, 'win32', { SystemRoot: 'C:\\Windows' });
  assert.deepEqual([windows.file, windows.args], ['C:\\Windows\\System32\\netstat.exe', ['-a', '-n', '-o']]);
  assert.deepEqual(windows.pids(netstat), [4120, 5230]);
});
