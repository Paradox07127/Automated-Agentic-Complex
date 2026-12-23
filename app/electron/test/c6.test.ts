import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type SSEEvent } from '../src/common/c6.ts';
import { agentdSwitchPorts } from '../src/common/switch.ts';
import { AgentdClient, FeedClient, NotSentError } from '../src/main/agentd/client.ts';

interface Fake {
  url: string;
  close(): Promise<void>;
}

async function fakeAgentd(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<Fake> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function withRuntime(fn: (dir: string, write: (base: string, token: string) => void) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'c6-'));
  const write = (base: string, token: string) => {
    writeFileSync(join(dir, 'tmp.json'), JSON.stringify({ schema: 1, base_url: base, ui_token: token }));
    renameSync(join(dir, 'tmp.json'), join(dir, 'ui-runtime.json'));
  };
  return fn(dir, write).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('requests carry the ui_token; a 401 reads ui-runtime.json again and retries once', async () => {
  let token = 'old';
  const fake = await fakeAgentd((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end('{"error":"unauthorized"}');
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"character": null, "focus": {}}');
  });
  await withRuntime(async (dir, write) => {
    write(fake.url, 'old');
    const client = new AgentdClient(join(dir, 'ui-runtime.json'));
    assert.deepEqual(await client.state(), { character: null, switchingTo: null });
    token = 'new';
    assert.equal((await client.request('POST', '/speech/cancel', {})).status, 401);
    // The file changed: the next request reads it before sending.
    write(fake.url, 'new');
    assert.equal((await client.request('POST', '/speech/cancel', {})).status, 200);
  }).finally(() => fake.close());
});

test('a request agentd refuses while it restarts is sent once more with its new token', async () => {
  await withRuntime(async (dir, write) => {
    const fake = await fakeAgentd((req, res) => {
      if (req.headers.authorization === 'Bearer new') return res.writeHead(200).end('{}');
      write(fake.url, 'new');
      res.writeHead(401).end('{}');
    });
    write(fake.url, 'old');
    try {
      assert.equal((await new AgentdClient(join(dir, 'ui-runtime.json')).request('POST', '/speech/cancel', {})).status, 200);
    } finally {
      await fake.close();
    }
  });
});

test('the token goes only to http on this machine\'s own address', async () => {
  const seen: (string | undefined)[] = [];
  const fake = await fakeAgentd((req, res) => { seen.push(req.headers.authorization); res.writeHead(200).end('{}'); });
  await withRuntime(async (dir, write) => {
    for (const base of [fake.url.replace('127.0.0.1', 'localhost'), fake.url.replace('http:', 'https:')]) {
      write(base, 'tok');
      await assert.rejects(new AgentdClient(join(dir, 'ui-runtime.json')).request('GET', '/state'), NotSentError, base);
    }
    assert.deepEqual(seen, []);
  }).finally(() => fake.close());
});

test('a DELETE body goes with its Content-Length, which agentd reads the body by', async () => {
  const seen: string[] = [];
  const fake = await fakeAgentd((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push(`${req.method} ${req.headers['content-length']} ${Buffer.concat(chunks).toString('utf8')}`);
      res.writeHead(200).end('{}');
    });
  });
  await withRuntime(async (dir, write) => {
    write(fake.url, 'tok');
    const client = new AgentdClient(join(dir, 'ui-runtime.json'));
    await client.request('DELETE', '/blacklist', { field: 'app', value: '删' });
    const sent = JSON.stringify({ field: 'app', value: '删' });
    assert.deepEqual(seen, [`DELETE ${Buffer.byteLength(sent)} ${sent}`]);
  }).finally(() => fake.close());
});

test('the feed reconnects after the stream ends and resumes from the last event id', async () => {
  const connections: (string | undefined)[] = [];
  const fake = await fakeAgentd((req, res) => {
    connections.push(req.headers['last-event-id'] as string | undefined);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (connections.length === 1) {
      res.end('event: stream\ndata: {"stream_epoch":"e1","latest_seq":4}\n\nevent: line\nid: e1-5\ndata: {"seq":5}\r\n\r\n');
    } else {
      res.write('event: line\nid: e1-6\ndata: {"seq":6}\n\n');
    }
  });
  await withRuntime(async (dir, write) => {
    write(fake.url, 't');
    const feed = new FeedClient(join(dir, 'ui-runtime.json'));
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
  }).finally(() => fake.close());
});

test('a request agentd never answers fails after the idle timeout, so a switch commit or abort ends as failed', { timeout: 10_000 }, async () => {
  const fake = await fakeAgentd(() => {});
  await withRuntime(async (dir, write) => {
    write(fake.url, 't');
    const client = new AgentdClient(join(dir, 'ui-runtime.json'), 0.3);
    const started = Date.now();
    await assert.rejects(client.request('POST', '/speech/cancel', {}), /timed out/);
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
    const ports = agentdSwitchPorts(client);
    assert.equal((await ports.commit('sw-1')).kind, 'failed');
    assert.equal((await ports.abort('sw-1')).kind, 'failed');
  }).finally(() => fake.close());
});
