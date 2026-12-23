import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { decodeLine, encodeLine, type Heartbeat, LineFramer, LineTooLong, MAX_LINE, Watchdog } from '../src/common/c3.ts';
import { a2cProblem } from '../src/common/c3.generated.ts';

const EXAMPLES = resolve(import.meta.dirname, '../../../protocol/C3-host-ipc/examples');
const bytes = (s: string) => new TextEncoder().encode(s);

test('every C3 example line survives the framing in 7-byte chunks, and the shell takes each one the renderer may send', () => {
  const files = readdirSync(EXAMPLES).filter((f) => f.endsWith('.ndjson'));
  assert.ok(files.length > 0, EXAMPLES);
  for (const file of files) {
    const lines = readFileSync(join(EXAMPLES, file), 'utf8').split('\n').filter((l) => l.trim() !== '');
    const framer = new LineFramer(), all = bytes(lines.map((l) => `${l}\n`).join('')), got: string[] = [];
    for (let at = 0; at < all.length; at += 7) got.push(...framer.append(all.subarray(at, at + 7)));
    assert.deepEqual(got, lines, file);
    for (const line of lines) {
      const m = decodeLine(line);
      assert.ok(m !== null && (!file.startsWith('avatar-to-companion') || a2cProblem(m) === null), `${file}: ${line.slice(0, 80)}`);
    }
  }
});

test('a line of exactly 65536 bytes with its newline is read; one byte more closes, with or without its newline', () => {
  const fill = (n: number) => JSON.stringify({ v: 1, type: 'trace', pad: 'x'.repeat(n - 31) });
  const exact = fill(MAX_LINE - 1);
  assert.deepEqual(new LineFramer().append(bytes(`${exact}\n`)), [exact]);
  assert.throws(() => new LineFramer().append(bytes(`${fill(MAX_LINE)}\n`)), LineTooLong);
  assert.throws(() => new LineFramer().append(bytes(fill(MAX_LINE))), LineTooLong, 'no newline yet');
  assert.doesNotThrow(() => encodeLine(JSON.parse(exact)));
  assert.throws(() => encodeLine(JSON.parse(fill(MAX_LINE))), /over 65536/);
});

const beat = (clickThrough: boolean, extra: Partial<Heartbeat> = {}): Heartbeat => ({ v: 1, type: 'heartbeat', seq: 0, click_through: clickThrough, ...extra });

/** The first kill of a renderer whose heartbeats come every 0.1 s until `until`, with the frames `at` says, checked until `end`. */
function killed(w: Watchdog, from: number, until: number, end: number, at: (t: number) => Partial<Heartbeat>, clickThrough = true) {
  for (let t = from; t < end; t += 0.1) {
    if (t < until) w.heartbeat(beat(clickThrough, at(t)), t);
    const v = w.check(t, false);
    if (v !== null && 'kill' in v) return { kill: v.kill, after: Math.round(t - until) };
  }
  return null;
}

test('a renderer that hangs is ended: no first heartbeat, silence, or frames that stop while active; a slow start and an idle one are not', () => {
  const none = () => ({});
  assert.deepEqual(killed(new Watchdog(100, null), 100, 100, 200, none), { kill: 'first_heartbeat_timeout', after: 10 });
  assert.deepEqual(killed(new Watchdog(0, 0), 0, 0, 200, none), { kill: 'first_heartbeat_timeout', after: 30 }, 'a slow start');
  assert.deepEqual(killed(new Watchdog(0), 0, 5, 100, none, false), { kill: 'heartbeat_timeout', after: 8 }, 'she takes the mouse');
  assert.deepEqual(killed(new Watchdog(0), 0, 5, 100, none), { kill: 'heartbeat_timeout', after: 10 }, 'clicks pass through her');
  const frozen = killed(new Watchdog(0), 0, 100, 100, (t) => ({ frames: Math.round(Math.min(t, 1) * 60), render: 'active' }));
  assert.equal(frozen?.kill, 'render_stall');
  assert.equal(killed(new Watchdog(0), 0, 100, 100, () => ({ frames: 5, render: 'idle' })), null);
});

test('system sleep is no hang: after Watchdog.reset the silence counts from the wake', () => {
  const w = new Watchdog(0);
  w.heartbeat(beat(false, { frames: 10, render: 'active' }), 1);
  w.reset(3601);
  assert.equal(w.check(3601.1, false), null);
  assert.deepEqual(w.check(3609.1, false), { kill: 'heartbeat_timeout' });
});
