// An agentd that refuses to run with its own `error: <code>` line is not restarted, so error.jsonl must not file it as an
// agentd_exit, whose words promise a restart; a crash without that line still is. Fake agentd are Node scripts.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentdSupervisor } from '../src/main/agentd/supervisor.ts';
import { loadConfig } from '../src/main/config.ts';
import { flushErrors, flushLogs, logPath } from '../src/main/log.ts';
import { until } from './wait.ts';

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

async function exitCodes(body: string): Promise<string[]> {
  return (await exitRecords(body)).map((r) => r.code);
}

/** error.jsonl's records and companion.log's agentd exit line after the fake agentd `body` ends. */
async function exitRecords(body: string, exitLine?: (line: string) => void): Promise<{ code: string; detail?: string }[]> {
  const dir = mkdtempSync(join(tmpdir(), 'refuse-rec-')), support = join(dir, 's');
  mkdirSync(support);
  const script = join(dir, 'agentd.cjs'), configPath = join(dir, 'config.json');
  writeFileSync(script, body);
  writeFileSync(configPath, JSON.stringify({ characters: [{ id: 'aster', name: '示例甲', avatar_app: join(dir, 'Avatar.app') }], agentd_dir: dir, python: process.execPath,
    agentd_port: await freePort(), support_dir: support, agentd_state_dir: join(dir, 'state') }));
  const supervisor = new AgentdSupervisor({ config: loadConfig(configPath), launcherScript: script, character: '' });
  try {
    supervisor.start();
    assert.ok(await until(20, () => supervisor.state.kind === 'failed' || supervisor.state.kind === 'backoff'), JSON.stringify(supervisor.state));
    await supervisor.stop();
    flushErrors();
    await flushLogs();
    exitLine?.(readFileSync(logPath(support, 'companion'), 'utf8').split('\n').find((l) => l.includes('exit child=agentd')) ?? '');
    const path = join(support, 'logs', 'error.jsonl');
    return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { code: string; detail?: string }) : [];
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

test('a refusal on its own error: line files no agentd_exit; a crash without one does', async () => {
  assert.deepEqual(await exitCodes(String.raw`console.error('2026-12-03T22:00:00.000-05:00 pid=4242 error: local_data_newer_version: agentd.sqlite is from a newer version');
process.exit(2);`), []);
  assert.deepEqual(await exitCodes(String.raw`console.error('Traceback (most recent call last)');
process.exit(1);`), ['agentd_exit']);
});

test('an agentd killed by a signal logs the signal and no cause from older output; its own error line stays the cause',
  { skip: process.platform === 'win32' && 'a Windows process ends by no signal' }, async () => {
    let line = '';
    const killed = await exitRecords(String.raw`console.error('2026-12-03T22:00:00.000-05:00 pid=4242 WARNING voice: gsv restarts after exit');
process.kill(process.pid, 'SIGKILL');`, (l) => { line = l; });
    assert.match(line, /exit child=agentd signal=9 runtime=/);
    assert.doesNotMatch(line, /cause=/);
    assert.deepEqual(killed.map((r) => [r.code, r.detail]), [['agentd_exit', undefined]]);

    await exitRecords(String.raw`console.error('2026-12-03T22:00:00.000-05:00 pid=4242 WARNING voice: gsv restarts after exit');
console.error('2026-12-03T22:00:01.000-05:00 pid=4242 error: port_in_use: 48800');
process.exit(2);`, (l) => { line = l; });
    assert.match(line, /exit child=agentd status=2 runtime=\S+ cause=error: port_in_use: 48800$/);
  });
