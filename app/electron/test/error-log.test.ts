// The logs (src/main/log.ts): a line written as the process exits, the rotation while running, and the per-key line limit
// (src/common/error-record.ts LineLimiter).
import assert from 'node:assert/strict';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ERROR_LOG, LineLimiter } from '../src/common/error-record.ts';
import { appendLog, flushLogs, prepareLogs } from '../src/main/log.ts';

const LOG_ROTATE_BYTES = 20 * 1024 * 1024;

test('LineLimiter: a key\'s repeats within the window are dropped, and its next line after it says how many', () => {
  const limit = new LineLimiter(), w = ERROR_LOG.windowMs;
  assert.deepEqual([limit.pass('a', 'x1', 0), limit.pass('a', 'x2', 1), limit.pass('b', 'y1', 2), limit.pass('a', 'x3', w - 1)],
    ['x1', null, 'y1', null]);
  assert.deepEqual([limit.pass('a', 'x4', w), limit.pass('a', 'x5', w + 1), limit.pass('b', 'y2', w + 2)], ['x4 (+2 more)', null, 'y2']);
});

test('a line whose write is under way when the process exits is still in the log', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'exit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = pathToFileURL(join(import.meta.dirname, '../src/main/log.ts')).href;
  // The exit comes in the microtask after the one that starts the write.
  const script = `import { appendLog } from ${JSON.stringify(log)};
appendLog(${JSON.stringify(dir)}, 'companion', 'last words');
queueMicrotask(() => queueMicrotask(() => process.exit(0)));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(join(dir, 'logs', 'companion.log'), 'utf8'), /companion: last words\n$/);
});

test('a log passing 20 MiB while the shell runs moves to .1: companion.log at its next line, a child-held log in place', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const dir = mkdtempSync(join(tmpdir(), 'rot-'));
  try {
    prepareLogs(dir);
    const logs = join(dir, 'logs');
    appendLog(dir, 'companion', 'first');
    await flushLogs();
    truncateSync(join(logs, 'companion.log'), LOG_ROTATE_BYTES + 1);
    appendLog(dir, 'companion', 'over the limit');
    await flushLogs();
    assert.ok(statSync(join(logs, 'companion.log.1')).size > LOG_ROTATE_BYTES);
    appendLog(dir, 'companion', 'after');
    await flushLogs();
    assert.match(readFileSync(join(logs, 'companion.log'), 'utf8'), /^\S+ pid=\d+ companion: after\n$/);
    // The renderer holds avatar.log open in append mode: emptied in place, its next write lands at the start.
    const fd = openSync(join(logs, 'avatar.log'), 'a');
    try {
      writeSync(fd, 'old\n');
      truncateSync(join(logs, 'avatar.log'), LOG_ROTATE_BYTES + 1);
      writeFileSync(join(logs, 'helper.log'), 'small\n');
      writeFileSync(join(logs, 'agentd-error.jsonl'), '');
      truncateSync(join(logs, 'agentd-error.jsonl'), LOG_ROTATE_BYTES + 1);
      // A minute on, the next line looks at every log.
      t.mock.timers.tick(60_000);
      appendLog(dir, 'companion', 'a minute on');
      await flushLogs();
      writeSync(fd, 'new\n');
    } finally {
      closeSync(fd);
    }
    assert.equal(readFileSync(join(logs, 'avatar.log'), 'utf8'), 'new\n');
    assert.ok(readFileSync(join(logs, 'avatar.log.1')).subarray(0, 4).equals(Buffer.from('old\n')));
    assert.equal(readFileSync(join(logs, 'helper.log'), 'utf8'), 'small\n');
    assert.equal(existsSync(join(logs, 'helper.log.1')), false);
    // agentd writes its own agentd-error.jsonl in the same envelope.
    assert.equal(statSync(join(logs, 'agentd-error.jsonl')).size, 0);
  } finally {
    await flushLogs();
    rmSync(dir, { recursive: true, force: true });
  }
});
