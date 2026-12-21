import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { decodeLine, encodeLine, type Heartbeat, LineFramer, LineTooLong, MAX_LINE, Watchdog } from '../src/common/c3.ts';
import { a2cProblem } from '../src/common/c3.generated.ts';

const EXAMPLES = resolve(import.meta.dirname, '../../../protocol/C3-host-ipc/examples');
const files = readdirSync(EXAMPLES).filter((f) => f.endsWith('.ndjson')).sort();
const bytes = (s: string) => new TextEncoder().encode(s);

test('every C3 example line decodes, encodes back to the same message, frames the same in 7-byte chunks, and the renderer\'s fit their definitions', () => {
  assert.ok(files.length >= 40, `${files.length} example files`);
  let count = 0;
  for (const file of files) {
    const text = readFileSync(join(EXAMPLES, file), 'utf8');
    const lines = text.split('\n').filter((l) => l.trim() !== '');
    for (const line of lines) {
      const m = decodeLine(line);
      assert.ok(m !== null, `${file}: ${line.slice(0, 80)}`);
      if (file.startsWith('avatar-to-companion')) assert.equal(a2cProblem(m), null, `${file}: ${line.slice(0, 80)}`);
      const encoded = encodeLine(m);
      assert.ok(encoded.endsWith('\n') && !encoded.slice(0, -1).includes('\n'), file);
      assert.deepEqual(JSON.parse(encoded), JSON.parse(line), file);
      count += 1;
    }
    const framer = new LineFramer(), all = bytes(lines.map((l) => `${l}\n`).join('')), got: string[] = [];
    for (let at = 0; at < all.length; at += 7) got.push(...framer.append(all.subarray(at, at + 7)));
    assert.deepEqual(got, lines, file);
  }
  assert.ok(count > 250, `${count} lines`);
});

test('a line of exactly 65536 bytes with its newline is read; one byte more closes, with or without its newline', () => {
  const fill = (n: number) => JSON.stringify({ v: 1, type: 'trace', pad: 'x'.repeat(n - 31) });
  const exact = fill(MAX_LINE - 1);
  assert.equal(bytes(exact).length, MAX_LINE - 1);
  assert.deepEqual(new LineFramer().append(bytes(`${exact}\n`)), [exact]);
  assert.throws(() => new LineFramer().append(bytes(`${fill(MAX_LINE)}\n`)), LineTooLong);
  assert.throws(() => new LineFramer().append(bytes(fill(MAX_LINE))), LineTooLong, 'no newline yet');
  assert.doesNotThrow(() => encodeLine(JSON.parse(exact)));
  assert.throws(() => encodeLine(JSON.parse(fill(MAX_LINE))), /over 65536/);
});

const beat = (clickThrough: boolean, extra: Partial<Heartbeat> = {}): Heartbeat => ({ v: 1, type: 'heartbeat', seq: 0, click_through: clickThrough, ...extra });

test('In the first 60 s after the renderer process started, the first-heartbeat and receiving limits are 3x; then as before', () => {
  // Process started at 0, hello at 5.
  const first = new Watchdog(5, 0);
  assert.equal(first.check(5 + 29.9, false), null);
  assert.deepEqual(first.check(5 + 30.1, false), { kill: 'first_heartbeat_timeout' });

  const receiving = new Watchdog(5, 0);
  receiving.heartbeat(beat(false), 6);
  receiving.check(6.5, false);
  assert.equal(receiving.check(6 + 23.9, false), null);
  assert.deepEqual(receiving.check(6 + 24.1, false), { kill: 'heartbeat_timeout' });

  const through = new Watchdog(5, 0);
  through.heartbeat(beat(true), 6);
  through.check(6.5, false);
  assert.deepEqual(through.check(6 + 10.1, false), { kill: 'heartbeat_timeout' }, 'clicked through keeps 10 s');

  // A renderer that presented frames and then stops is hung, not slow to start: render_stall keeps 4 s.
  const stall = new Watchdog(5, 0);
  stall.heartbeat(beat(true, { frames: 60, render: 'active' }), 6);
  for (let t = 6.1; t < 6 + 3.9; t += 0.1) {
    stall.heartbeat(beat(true, { frames: 60, render: 'active' }), t);
    assert.equal(stall.check(t, false), null, `${t}`);
  }
  stall.heartbeat(beat(true, { frames: 60, render: 'active' }), 6 + 4.1);
  assert.deepEqual(stall.check(6 + 4.1, false), { kill: 'render_stall' });

  // Past the window the limits are the plain ones, though the hello came late.
  const late = new Watchdog(70, 0);
  assert.deepEqual(late.check(70 + 10.1, false), { kill: 'first_heartbeat_timeout' });
  const after = new Watchdog(5, 0);
  after.heartbeat(beat(false), 61);
  after.check(61.5, false);
  assert.deepEqual(after.check(61 + 8.1, false), { kill: 'heartbeat_timeout' });
});

test('Frames that stop growing while active for 4 s kill; idle does not', () => {
  const w = new Watchdog(0);
  let killedAt: number | null = null;
  for (let t = 0.1; t < 6 && killedAt === null; t += 0.1) {
    w.heartbeat(beat(true, { frames: t < 1 ? Math.round(t * 60) : 60, render: 'active' }), t);
    const v = w.check(t, false);
    if (v !== null) {
      assert.deepEqual(v, { kill: 'render_stall' });
      killedAt = t;
    }
  }
  assert.ok(killedAt !== null && killedAt > 4.8 && killedAt < 5.2, `killed at ${killedAt}`);
  const idle = new Watchdog(0);
  for (let t = 0.1; t < 8; t += 0.1) {
    idle.heartbeat(beat(true, { frames: 5, render: 'idle' }), t);
    assert.equal(idle.check(t, false), null);
  }
});

test('Watchdog.reset restarts heartbeat and render-progress clocks across system sleep', () => {
  const w = new Watchdog(0);
  w.heartbeat(beat(false, { frames: 10, render: 'active' }), 1);
  // Sleep for 1 hour (3600 s); without reset this would immediately fire heartbeat_timeout.
  w.reset(3601);
  assert.equal(w.check(3601.1, false), null);
  assert.deepEqual(w.check(3601.4, false), { log: 'stale' });
  assert.equal(w.check(3604.9, false), null);
  assert.deepEqual(w.check(3609.1, false), { kill: 'heartbeat_timeout' });

  // Also resets first-heartbeat deadline when no heartbeat arrived before sleep.
  const first = new Watchdog(0);
  first.reset(500);
  assert.equal(first.check(509.9, false), null);
  assert.deepEqual(first.check(510.1, false), { kill: 'first_heartbeat_timeout' });
});
