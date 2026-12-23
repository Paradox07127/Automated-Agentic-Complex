// AgentdSupervisor's `onHealth` against a fake agentd in Node whose /health walks through stages and
// degraded subsystems before it is ready; the host's C6 check of a ready reply; a restart with a catalog set after the launch;
// --settings-defaulted while config.json carries the shell's defaults.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { stateText } from '../src/common/agentd.ts';
import { AgentdSupervisor, portAvailable } from '../src/main/agentd/supervisor.ts';
import { loadConfig } from '../src/main/config.ts';
import { settle, sleep, until } from './wait.ts';

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

/** A fake agentd that answers every /health with `reply`. */
const fakeReady = (reply: Record<string, unknown>) => String.raw`
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
require('node:http').createServer((req, res) => res.writeHead(200).end(${JSON.stringify(JSON.stringify(reply))})).listen(port, '127.0.0.1');
`;

test('a ready agentd whose c6_contract is not the host\'s C6 fails without a restart; the host\'s version runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-')), support = join(dir, 's');
  mkdirSync(support);
  const configPath = join(dir, 'config.json'), port = await freePort();
  writeFileSync(configPath, JSON.stringify({ characters: [{ id: 'aster', name: '示例甲', avatar_app: join(dir, 'Avatar.app') }], agentd_dir: dir, python: process.execPath,
    agentd_port: port, support_dir: support, agentd_state_dir: join(dir, 'state') }));
  const run = async (contract: string, settled: () => Promise<boolean>) => {
    const script = join(dir, `agentd-${contract}.cjs`), launches = join(dir, `launches-${contract}`);
    writeFileSync(launches, '');
    writeFileSync(script, `require('node:fs').appendFileSync(${JSON.stringify(launches)}, 'x');\n`
      + fakeReady({ status: 'ok', degraded: [], c6_contract: contract }));
    const seen: string[] = [];
    const supervisor = new AgentdSupervisor({ config: loadConfig(configPath), launcherScript: script, character: '', c6Contract: '1',
      onStatus: (s) => seen.push(stateText(s)) });
    try {
      supervisor.start();
      assert.ok(await until(10, () => ['running', 'failed'].includes(supervisor.state.kind)), stateText(supervisor.state));
      assert.ok(await until(10, settled));
      // A crash goes through `backoff` as soon as the child exits, so a restart would show in `seen` by now.
      await settle(5);
      return [...seen, `port free ${await portAvailable(port)}`, `launches ${readFileSync(launches, 'utf8').length}`];
    } finally {
      await supervisor.stop();
    }
  };
  try {
    assert.deepEqual(await run('v2', () => portAvailable(port)),
      ['starting', 'failed(后台服务与当前应用的版本不一致，请重新安装应用)', 'port free true', 'launches 1']);
    assert.deepEqual(await run('v1', async () => !(await portAvailable(port))), ['starting', 'running', 'port free false', 'launches 1']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a system sleep while agentd starts counts toward neither its ready nor its health deadline', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'health-')), support = join(dir, 's');
  mkdirSync(support);
  const script = join(dir, 'agentd.cjs');
  writeFileSync(script, fakeReady({ status: 'starting', stage: 'store', degraded: [] }));
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ characters: [{ id: 'aster', name: '示例甲', avatar_app: join(dir, 'Avatar.app') }], agentd_dir: dir,
    python: process.execPath, agentd_port: await freePort(), support_dir: support, agentd_state_dir: join(dir, 'state') }));
  const stages: (string | null)[] = [];
  // Only the wall clock is faked: timers, and agentd, run on as they do.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const supervisor = new AgentdSupervisor({ config: loadConfig(configPath), launcherScript: script, character: '',
    onHealth: (stage) => stages.push(stage) });
  try {
    supervisor.start();
    for (let i = 0; i < 1000 && stages.length === 0; i += 1) await sleep(10);
    assert.deepEqual(stages, ['store']);
    // Asleep: the wall clock jumped an hour while neither the shell nor agentd ran.
    t.mock.timers.setTime(Date.now() + 3600_000);
    await sleep(500);
    assert.equal(stateText(supervisor.state), 'starting');
  } finally {
    await supervisor.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a restart after config.json names a usable character_catalog starts agentd the first launch left without a library', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-')), support = join(dir, 's');
  mkdirSync(support);
  const script = join(dir, 'agentd.cjs');
  writeFileSync(script, fakeReady({ status: 'ok', degraded: [] }));
  const configPath = join(dir, 'config.json');
  // As preparePackaged writes it on a first launch without every seed component.
  const first = { characters: [{ id: 'aster', name: '示例甲', avatar_app: join(dir, 'Avatar.app') }], agentd_dir: dir, python: process.execPath,
    agentd_port: await freePort(), support_dir: support, agentd_state_dir: join(dir, 'state'),
    character_library_missing: ['characters.aster'] };
  writeFileSync(configPath, JSON.stringify(first));
  const supervisor = new AgentdSupervisor({ config: loadConfig(configPath), reload: () => loadConfig(configPath), launcherScript: script,
    character: '' });
  try {
    supervisor.start();
    assert.equal(stateText(supervisor.state), 'failed(未找到角色库：缺少 characters.aster 组件)');
    const catalog = resolve(import.meta.dirname, '../../../agent/agentd/tests/fixtures/characters/current.json');
    writeFileSync(configPath, JSON.stringify({ ...first, character_catalog: catalog }));
    await supervisor.restart();
    assert.ok(await until(10, () => supervisor.state.kind === 'running'), stateText(supervisor.state));
  } finally {
    await supervisor.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agentd hears that config.json holds the shell\'s defaults at every launch, restarts too, until a save drops their mark', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-')), support = join(dir, 's');
  mkdirSync(support);
  const script = join(dir, 'agentd.cjs');
  writeFileSync(script, fakeReady({ status: 'ok', degraded: [] }));
  const configPath = join(dir, 'config.json');
  const saved = { characters: [{ id: 'aster', name: '示例甲', avatar_app: join(dir, 'Avatar.app') }], agentd_dir: dir,
    python: process.execPath, agentd_port: await freePort(), support_dir: support, agentd_state_dir: join(dir, 'state'), share_page_text: false };
  writeFileSync(configPath, JSON.stringify({ ...saved, settings_defaulted: true }));
  const supervisor = new AgentdSupervisor({ config: loadConfig(configPath), reload: () => loadConfig(configPath), launcherScript: script,
    character: '', privacyConfigPath: configPath });
  const launches: string[][] = [];
  const run = async (_file: string, args: string[]) => {
    launches.push(args);
    return { status: 0, last: '', stderr: '' };
  };
  try {
    await supervisor.resetLocalData(run);
    await supervisor.restart();
    await supervisor.resetLocalData(run);
    writeFileSync(configPath, JSON.stringify(saved));
    await supervisor.restart();
    await supervisor.resetLocalData(run);
    assert.deepEqual(launches.map((args) => args.includes('--settings-defaulted')), [true, true, false]);
  } finally {
    await supervisor.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
