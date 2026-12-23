// AgentStore and AgentdClient against a fake agentd's /feed.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentdClient } from '../src/main/agentd/client.ts';
import { AgentStore } from '../src/main/agentd/store.ts';
import { until } from './wait.ts';

async function agentd(handler: RequestListener, run: (runtime: string, port: number, write: (base: string) => void) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'store-')), runtime = join(dir, 'ui-runtime.json'), server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  const write = (base: string) => writeFileSync(runtime, JSON.stringify({ base_url: base, ui_token: 'token' }));
  write(`http://127.0.0.1:${port}`);
  try {
    await run(runtime, port, write);
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a feed stream that sends nothing for the idle timeout ends, before and after its headers', async () => {
  await agentd((req, res) => { if (req.headers['last-event-id'] === 'headers') res.writeHead(200).flushHeaders(); }, async (runtime) => {
    for (const resume of [undefined, 'headers']) {
      const ended = new AgentdClient(runtime, 0.2).stream('/feed', resume, new AbortController().signal, () => {}).then(() => 'ended', () => 'ended');
      const late = new Promise((r) => setTimeout(() => r('still open'), 3000).unref());
      assert.equal(await Promise.race([ended, late]), 'ended', String(resume));
    }
  });
});

test('a subscriber that throws stops neither the later subscribers, the reloads nor the stream', async () => {
  await agentd((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write('id: e1-1\nevent: gap\ndata: {}\n\nid: e1-2\nevent: line\ndata: {}\n\n');
  }, async (runtime) => {
    const seen: string[] = [];
    let reloads = 0;
    const store = new AgentStore(runtime, () => 60_000, () => {});
    store.subscribe(() => { throw new Error('contents destroyed'); });
    store.subscribe((e) => seen.push(e.event));
    store.onReload(() => { reloads += 1; });
    try {
      store.start();
      assert.ok(await until(5, () => seen.length === 2), JSON.stringify(seen));
      assert.deepEqual([seen, reloads, store.connection], [['gap', 'line'], 1, 'connected']);
    } finally {
      store.stop();
    }
  });
});

test('the token goes to no base_url but http on 127.0.0.1 or [::1] with a port', async () => {
  let requests = 0;
  await agentd((_req, res) => { requests += 1; res.writeHead(200).end('{}'); }, async (runtime, port, write) => {
    for (const base of ['http://203.0.113.5:9', `http://localhost:${port}`, `https://127.0.0.1:${port}`, `http://u:p@127.0.0.1:${port}`,
      `http://127.0.0.1:${port}/elsewhere`, `http://127.0.0.1:${port}@203.0.113.5`]) {
      write(base);
      const client = new AgentdClient(runtime, 0.5);
      await assert.rejects(client.request('GET', '/state'), base);
      await assert.rejects(async () => client.stream('/feed', undefined, new AbortController().signal, () => {}), base);
    }
    assert.equal(requests, 0);
    write(`http://127.0.0.1:${port}/`);
    assert.equal((await new AgentdClient(runtime).request('GET', '/state')).status, 200);
  });
});
