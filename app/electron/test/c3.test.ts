import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  type AvatarHello, avatarHello, behaviorCapabilities, type C3Message, companionHello, decodeLine, encodeLine, failureOf, fpsTier,
  type Heartbeat, helloFallback, LineFramer, LineTooLong, MAX_LINE, touchSettings,
  Watchdog,
} from '../src/common/c3.ts';

const EXAMPLES = resolve(import.meta.dirname, '../../../protocol/C3-host-ipc/examples');
const files = readdirSync(EXAMPLES).filter((f) => f.endsWith('.ndjson')).sort();
const bytes = (s: string) => new TextEncoder().encode(s);

test('every C3 example line decodes, encodes back to the same message, and frames the same in 7-byte chunks', () => {
  assert.ok(files.length >= 40, `${files.length} example files`);
  let count = 0;
  for (const file of files) {
    const text = readFileSync(join(EXAMPLES, file), 'utf8');
    const lines = text.split('\n').filter((l) => l.trim() !== '');
    for (const line of lines) {
      const m = decodeLine(line);
      assert.ok(m !== null, `${file}: ${line.slice(0, 80)}`);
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

test('a multibyte character split across reads decodes whole', () => {
  const line = JSON.stringify({ v: 1, type: 'hello', role: 'avatar', pid: 1, protocol: 1, appearances: [{ id: 'a', name: '满潜' }] });
  const all = bytes(`${line}\n`), cut = all.indexOf(0xe6) + 1, framer = new LineFramer();
  assert.deepEqual(framer.append(all.subarray(0, cut)), []);
  assert.deepEqual(framer.append(all.subarray(cut)), [line]);
});

test('lines that are not a v1 object with a type are dropped', () => {
  for (const line of ['', 'x', '[]', 'null', '{"type":"hello"}', '{"v":2,"type":"hello"}', '{"v":1}', '{"v":1,"type":3}']) {
    assert.equal(decodeLine(line), null, line);
  }
  assert.deepEqual(decodeLine('{"v":1,"type":"future","x":1}'), { v: 1, type: 'future', x: 1 });
});

test('failureOf and helloFallback: the reason is the code, a detail of 1-500 characters kept, any other left out', () => {
  const [hello, ...failed] = readFileSync(join(EXAMPLES, 'avatar-to-companion-errors.ndjson'), 'utf8').split('\n').filter((l) => l !== '')
    .map((l) => decodeLine(l)!);
  assert.deepEqual(helloFallback(avatarHello(hello!)!), { requested: 'aster', code: 'pack_frame_missing',
    detail: 'no vulkan\\frame.bin in C:\\Users\\me\\AppData\\Roaming\\Agentic Complex\\characters\\aster' });
  assert.deepEqual(failed.map((m) => failureOf(m)?.code), ['load_failed', 'expression_mapping_unadaptable', 'pack_clip_missing', 'pack_rejected']);
  assert.equal(failureOf(failed[2]!)!.detail, failed[2]!.detail);
  assert.deepEqual(failureOf(failed[3]!), { code: 'pack_rejected' });
  for (const detail of ['', 'x'.repeat(501), 3]) assert.deepEqual(failureOf({ reason: 'load_failed', detail }), { code: 'load_failed' });
  assert.deepEqual(failureOf({ reason: 'load_failed', detail: '错'.repeat(500) }), { code: 'load_failed', detail: '错'.repeat(500) });
  assert.equal(failureOf({ detail: 'x' }), null);
  const plain = avatarHello({ v: 1, type: 'hello', role: 'avatar', pid: 1, protocol: 1, capabilities: [] })!;
  assert.equal(helloFallback(plain), null);
  // Lines as a renderer may send them, not as the type has them.
  const malformed = (fallback: unknown) => ({ ...plain, fallback: fallback as AvatarHello['fallback'] });
  assert.equal(helloFallback(malformed({ code: 'load_failed' })), null);
  assert.equal(helloFallback(malformed({ requested: 'aster' })), null);
});

test("the Companion's hello and fps_tier", () => {
  assert.deepEqual(companionHello(7, { version: '1' }), { v: 1, type: 'hello', role: 'companion', pid: 7, protocol: 1,
    capabilities: ['capsules_global', 'watchdog', 'actions', 'keep_clear', 'action_loop', 'layers', 'mod_settings'], build: { version: '1' } });
  const fps = { userFps: 45, batteryLow: true };
  assert.deepEqual(fpsTier({ paused: false, ...fps }), { v: 1, type: 'fps_tier', tier: 'interactive', fps: 60, user_fps: 45, battery_low: true });
  assert.deepEqual(fpsTier({ paused: true, ...fps }), { v: 1, type: 'fps_tier', tier: 'paused', fps: 0, user_fps: 45, battery_low: true });
});

test('touch settings: a missing key keeps its default, pinch off and the rest on; anything but a boolean is false', () => {
  assert.deepEqual(touchSettings({}), { regions: true, pat: true, pinch: false, greet: true });
  assert.deepEqual(touchSettings({ touch_regions: false, head_pat: false, cheek_pinch: true, greet_on_resume: false }),
    { regions: false, pat: false, pinch: true, greet: false });
  assert.deepEqual(touchSettings({ touch_regions: 1, head_pat: null, cheek_pinch: 'true', greet_on_resume: 0 }),
    { regions: false, pat: false, pinch: false, greet: false });
});

test("an error-free list's behavior_capabilities, from the renderer fixtures", () => {
  const lines = (file: string) => readFileSync(join(EXAMPLES, file), 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => decodeLine(l)!);
  const list = lines('avatar-to-companion-behavior-capabilities.ndjson').find((m) => m.type === 'actions')!;
  assert.deepEqual(behaviorCapabilities(list), { short_walk: null, 'sit@window': '当前角色未配置 window_top 坐姿与接触点' });
  const base: C3Message = { v: 1, type: 'actions', character: 'aster', actions: [], switches: {} };
  assert.equal(behaviorCapabilities(base), null);
  assert.equal(behaviorCapabilities({ ...base, error: 'not_ready', behavior_capabilities: {} }), null);
  assert.equal(behaviorCapabilities({ ...base, behavior_capabilities: null }), null);
  assert.deepEqual(behaviorCapabilities({ ...base, behavior_capabilities: {} }), {});
});

const beat = (clickThrough: boolean, extra: Partial<Heartbeat> = {}): Heartbeat => ({ v: 1, type: 'heartbeat', seq: 0, click_through: clickThrough, ...extra });

test('No first heartbeat for 10 s, 8.0 s silent while taking the mouse, 10 s while clicked through', () => {
  const first = new Watchdog(0);
  assert.equal(first.check(9.9, false), null);
  assert.deepEqual(first.check(10.1, false), { kill: 'first_heartbeat_timeout' });

  const receiving = new Watchdog(0);
  receiving.heartbeat(beat(false), 1);
  assert.equal(receiving.check(1.2, false), null);
  assert.deepEqual(receiving.check(1.35, false), { log: 'stale' });
  assert.equal(receiving.check(1.5, false), null, 'logged once');
  assert.equal(receiving.check(8.9, false), null);
  assert.deepEqual(receiving.check(9.1, false), { kill: 'heartbeat_timeout' });
  assert.deepEqual(receiving.heartbeat(beat(false), 1.6), { log: 'resumed' });

  const through = new Watchdog(0);
  through.heartbeat(beat(true), 1);
  through.check(2, false);
  assert.equal(through.check(10.9, false), null);
  assert.deepEqual(through.check(11.1, false), { kill: 'heartbeat_timeout' });

  const hidden = new Watchdog(0);
  hidden.heartbeat(beat(false), 1);
  hidden.check(1.5, true);
  assert.equal(hidden.check(5, true), null, 'hidden counts as clicked through');
});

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
