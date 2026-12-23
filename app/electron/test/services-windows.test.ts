// Check the actual process holding a Windows port.
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { portListeners } from '../src/main/platform/index.ts';

const WINDOWS_ONLY = process.platform === 'win32' ? false : 'uses Windows netstat';

test('netstat names this node as the listener of a port it holds', { skip: WINDOWS_ONLY }, async () => {
  const server = createServer();
  const port = await new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
  try {
    assert.deepEqual(await portListeners(port, 'windows'), [process.pid]);
  } finally {
    server.close();
  }
});
