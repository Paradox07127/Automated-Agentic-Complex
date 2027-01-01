// AgentStore and AgentdClient against a fake agentd's /feed.
import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { SSEEvent } from '../src/common/c6.ts';
import { agentdSwitchPorts } from '../src/common/switch.ts';
import { AgentdClient, FeedClient } from '../src/main/agentd/client.ts';
import { AgentStore } from '../src/main/agentd/store.ts';
import { until } from './wait.ts';

async function agentd(handler: RequestListener, run: (runtime: string, port: number, write: (base: string, token?: string) => void) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'store-')), runtime = join(dir, 'ui-runtime.json'), server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  const write = (base: string, token = 'token') => {
    writeFileSync(`${runtime}.tmp`, JSON.stringify({ base_url: base, ui_token: token }));
    renameSync(`${runtime}.tmp`, runtime);
  };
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
      assert.deepEqual([seen, reloads], [['gap', 'line'], 1]);
    } finally {
      store.stop();
    }
  });
});

test('the connection is told as it opens, drops and is refused, and is tried again after each', async () => {
  let asked = 0, left = false;
  await agentd((_req, res) => {
    if (++asked === 2) {
      // A refusal whose body never ends keeps no socket.
      res.on('close', () => { left = true; });
      return void res.writeHead(401).write('no');
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write(': open\n\n');
    if (asked === 1) setTimeout(() => res.destroy(), 50);
  }, async (runtime) => {
    const seen: string[] = [];
    const store = new AgentStore(runtime, () => 10, () => {}, (c) => seen.push(c));
    try {
      store.start();
      assert.ok(await until(5, () => seen.length === 4), JSON.stringify(seen));
      assert.deepEqual(seen, ['connected', 'offline', 'unauthorized', 'connected']);
      assert.ok(await until(2, () => left));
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

test('a request agentd refuses while it restarts is sent once more with its new token', async () => {
  let restart = () => {};
  await agentd((req, res) => {
    if (req.headers.authorization === 'Bearer new') return res.writeHead(200).end('{}');
    restart();
    res.writeHead(401).end('{}');
  }, async (runtime, port, write) => {
    restart = () => write(`http://127.0.0.1:${port}`, 'new');
    assert.equal((await new AgentdClient(runtime).request('POST', '/speech/cancel', {})).status, 200);
  });
});

test('a DELETE body goes with its Content-Length, which agentd reads the body by', async () => {
  const seen: string[] = [];
  await agentd((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push(`${req.method} ${req.headers['content-length']} ${Buffer.concat(chunks).toString('utf8')}`);
      res.writeHead(200).end('{}');
    });
  }, async (runtime) => {
    const client = new AgentdClient(runtime);
    await client.request('DELETE', '/blacklist', { field: 'app', value: '删' });
    const sent = JSON.stringify({ field: 'app', value: '删' });
    assert.deepEqual(seen, [`DELETE ${Buffer.byteLength(sent)} ${sent}`]);
  });
});

test('the feed reconnects after the stream ends and resumes from the last event id', async () => {
  const connections: (string | undefined)[] = [];
  await agentd((req, res) => {
    connections.push(req.headers['last-event-id'] as string | undefined);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (connections.length === 1) {
      res.end('event: stream\ndata: {"stream_epoch":"e1","latest_seq":4}\n\nevent: line\nid: e1-5\ndata: {"seq":5}\r\n\r\n');
    } else {
      res.write('event: line\nid: e1-6\ndata: {"seq":6}\n\n');
    }
  }, async (runtime) => {
    const feed = new FeedClient(runtime);
    const events: SSEEvent[] = [];
    await new Promise<void>((resolve) => {
      feed.start((e) => {
        events.push(e);
        if (e.id === 'e1-6') resolve();
      });
    });
    feed.stop();
    assert.deepEqual(connections, [undefined, 'e1-5']);
    assert.deepEqual(events.map((e) => e.data), ['{"stream_epoch":"e1","latest_seq":4}', '{"seq":5}', '{"seq":6}']);
  });
});

test('a request agentd never answers fails after the idle timeout, so a switch ends as failed', { timeout: 10_000 }, async () => {
  await agentd(() => {}, async (runtime) => {
    const client = new AgentdClient(runtime, 0.3);
    const started = Date.now();
    await assert.rejects(client.request('POST', '/speech/cancel', {}), /timed out/);
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
    assert.equal((await agentdSwitchPorts(client).setAgentdCharacter('b')).kind, 'failed');
  });
});
