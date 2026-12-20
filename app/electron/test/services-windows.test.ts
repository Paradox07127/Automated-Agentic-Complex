// Check the actual process holding a Windows port.
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { basename } from 'node:path';
import { test } from 'node:test';
import { ownSshListeners, portListeners } from '../src/main/platform/index.ts';

const WINDOWS_ONLY = process.platform === 'win32' ? false : 'uses Windows netstat and tasklist';

test('netstat and tasklist name this node as the listener of a port it holds, which is not ours', { skip: WINDOWS_ONLY }, async () => {
  const server = createServer();
  const port = await new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
  try {
    const listed = await portListeners(port, 'windows');
    assert.deepEqual(listed, [{ pid: process.pid, uid: undefined, command: basename(process.execPath) }]);
    assert.equal(ownSshListeners(listed, 'windows'), false);
  } finally {
    server.close();
  }
});
