import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Holder = Json[] | { [key: string]: Json };

// Invalid renderer examples the shell takes, by what validate.py refuses them for.
const SHELL_TAKES: Record<string, string[]> = {
  'a capability the hello does not list, which link.ts refuses after the shape check': [
    'action-played-chain-without-capability', 'action-progress-without-capability', 'actions-media-without-capability',
    'attach-without-capability', 'camera-gesture-without-capability', 'captured-looks-without-capability',
    'click-region-without-capability', 'drop-without-capability', 'mod-settings-without-capability',
    'motion-overrides-without-capability', 'moving-without-capability', 'pipeline-face-without-lens',
    'pipeline-without-capability', 'pose-state-without-capability', 'right-drag-without-capability',
    'room-seat-without-capability', 'unit-state-without-capability',
  ],
  'a rule of validate.py RULES': [
    'action-played-chain-not-id', 'action-progress-past-end', 'actions-duplicate-id', 'actions-error-with-items',
    'actions-switches-missing-id', 'capsules-visual-window-space', 'character-change-failed-shell-code',
    'character-change-failed-timeout', 'hello-fallback-shell-code', 'hello-hidden-not-in-layers',
  ],
  'a range, length, item count, pattern or uniqueness, also where one picks the anyOf branch': [
    'action-played-long-play-id', 'action-progress-zero-duration', 'actions-capability-empty', 'actions-capability-long',
    'actions-too-many', 'actions-zero-duration', 'attach-empty-track', 'behavior-receipt-blocked-empty-reason',
    'behavior-receipt-empty-detail', 'behavior-receipt-long-id', 'behavior-receipt-negative-generation',
    'camera-gesture-zoom-zero', 'capsule-3d-point', 'capsule-zero-radius', 'capsules-head-two-numbers',
    'capsules-head-zero-radius', 'capsules-huge-coordinate', 'capsules-stand-three-numbers', 'capsules-stand-zero-width',
    'capsules-visual-zero-width', 'character-change-failed-empty-detail', 'character-change-failed-long-detail',
    'character-changed-long-id', 'character-changed-negative-ms', 'drop-device-path', 'drop-empty-items',
    'drop-seventeen-items', 'frame-zero-width', 'heartbeat-negative-seq', 'hello-appearances-empty',
    'hello-duplicate-capability', 'hello-empty-character', 'hello-fallback-long-detail',
    'motion-overrides-applied-over-limit', 'motion-request-bad-request-id', 'motion-request-eleven-seconds',
    'pipeline-face-shape', 'placement-scale-out-of-range', 'playback-negative-sample', 'pose-state-long-id',
    'room-seat-zero-width', 'speech-cancel-empty-id', 'stats-paused-with-gpu-load', 'stats-paused-with-p95',
    'trace-51-events', 'trace-empty', 'track-surface-zero-generation', 'track-surface-zero-window',
    'unit-state-negative-at-ms', 'unit-state-point-three-numbers', 'untrack-surface-empty-id',
  ],
  'a key additionalProperties false or a false property leaves out, also where one picks the anyOf branch': [
    'ack-room-rects-not-ok', 'action-progress-extra-key', 'action-switches-error-with-adjusted', 'pipeline-bust-cut',
    'pipeline-camera-mode', 'reaction-extra-key', 'right-drag-extra-key', 'unit-state-extra-key',
  ],
  'a key dependentRequired asks for': ['drag-missing-grab', 'hello-appearance-without-list', 'hello-layers-without-hidden'],
  'the 4096-byte motion_request line': ['motion-request-long-line'],
};

test('the shell refuses a line of every invalid renderer example but those listed, which only validate.py refuses', () => {
  const listed = new Set(Object.values(SHELL_TAKES).flat().map((stem) => `a2c-${stem}.ndjson`));
  const invalid = readdirSync(join(EXAMPLES, 'invalid')).filter((f) => f.startsWith('a2c-')).sort();
  const wrong: string[] = [];
  for (const file of invalid) {
    const lines = readFileSync(join(EXAMPLES, 'invalid', file), 'utf8').split('\n').filter((l) => l !== '');
    const refused = lines.some((line) => { const m = decodeLine(line); return m === null || a2cProblem(m) !== null; });
    if (refused === listed.has(file)) wrong.push(`${file}: shell ${refused ? 'refuses a line; take it off the list' : 'takes every line'}`);
  }
  assert.deepEqual(wrong, []);
  assert.deepEqual([...listed].filter((f) => !invalid.includes(f)), [], 'listed files that are gone');
  assert.ok(invalid.length > 150 && invalid.length - listed.size > 60, `${invalid.length} files, ${listed.size} listed`);
});

const REPO = resolve(import.meta.dirname, '../../..');
// Per line: validate.py's problems; those its schema engine finds against what the shell checks of the definition
// (gen_messages.shape: kinds, required keys, enum and const); and the problem validate.py owes each string holding a
// NUL whose definition has maxBytes, found by walking the definition here.
const ORACLE = `
import json, sys
root = sys.argv[1]
sys.path[:0] = [root + '/protocol/C3-host-ipc', root + '/protocol/tools']
import gen_messages, validate
from infra import schema
shapes = {t: gen_messages.shape(d) for t, d in validate.MESSAGES['a2c'].items()}
def shape_problems(line):
    try:
        m = json.loads(line.decode('utf-8'), parse_constant=validate.reject_constant)
    except ValueError:
        return ['not JSON']
    if not isinstance(m, dict) or not schema.KINDS['integer'](m.get('v')) or m['v'] != 1 or not isinstance(m.get('type'), str):
        return ['not a message']
    return [f'{p}: {w}' for p, w in schema.problems(shapes[m['type']], m)] if m['type'] in shapes else ['unknown type']
# Under an anyOf, validate.py may name the problem of another branch as close as the one with the NUL.
def nul_paths(d, v, path, any_of=False):
    if not isinstance(d, dict):
        return []
    any_of = any_of or 'anyOf' in d
    if isinstance(v, str):
        return [(path, any_of)] if '\\0' in v and 'maxBytes' in d else []
    if isinstance(v, dict):
        props, extra = d.get('properties', {}), d.get('additionalProperties')
        return [p for k, x in v.items() for p in nul_paths(props.get(k, extra), x, f'{path}.{k}', any_of)]
    if isinstance(v, list):
        prefix = d.get('prefixItems', [])
        return [p for i, x in enumerate(v) for p in nul_paths(prefix[i] if i < len(prefix) else d.get('items'), x, f'{path}[{i}]', any_of)]
    return []
def nul_owed(line):
    try:
        m = json.loads(line.decode('utf-8'))
    except ValueError:
        return []
    d = validate.MESSAGES['a2c'].get(m.get('type')) if isinstance(m, dict) and isinstance(m.get('type'), str) else None
    return [[f'line 1: {m["type"]}{p}: holds a NUL', any_of] for p, any_of in nul_paths(d, m, '')] if d else []
for line in sys.stdin.buffer.read().split(b'\\n')[:-1]:
    print(json.dumps([validate.check_lines(line + b'\\n', 'a2c', session=False), shape_problems(line), nul_owed(line)]))
`;

// mulberry32
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
// Integral numbers stay under 2^53: above it every double is an integer to JavaScript and a float to Python, and no
// renderer prints one for an integer field.
const ODD: Json[] = [null, true, false, 0, 1, -1, 7, 0.5, -2.5, 1e9, '', 'x', 'a\u0000b', 'x'.repeat(300), '中文', 'a\nb', [], [0, 1], ['x'], {}, { x: 1 }];

function slots(v: Json, out: Array<[Holder, string | number]>): void {
  if (Array.isArray(v)) v.forEach((item, i) => { out.push([v, i]); slots(item, out); });
  else if (v !== null && typeof v === 'object') for (const [k, item] of Object.entries(v)) { out.push([v, k]); slots(item, out); }
}

const put = (holder: Holder, key: string | number, value: Json) => {
  if (Array.isArray(holder)) holder[key as number] = value;
  else holder[key as string] = value;
};

/** One change to m in place, as a renderer out of step with the definitions might send it; what it did. */
function mutate(m: { [key: string]: Json }, rnd: () => number, values: Json[], keys: string[], types: string[]): string {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const all: Array<[Holder, string | number]> = [];
  slots(m, all);
  const [holder, key] = pick(all);
  const here = (holder as Record<string | number, Json>)[key]!;
  const value = structuredClone(rnd() < 0.5 ? pick(ODD) : pick(values));
  switch (pick(['drop', 'set', 'extra', 'nul', 'type'] as const)) {
    case 'drop':
      if (Array.isArray(holder)) holder.splice(key as number, 1);
      else delete holder[key as string];
      return `drop ${key}`;
    case 'set':
      put(holder, key, value);
      return `${key}=${JSON.stringify(value)}`;
    case 'extra': {
      const target = here !== null && typeof here === 'object' && !Array.isArray(here) ? here : m, name = pick(keys);
      target[name] = value;
      return `add ${name}=${JSON.stringify(value)}`;
    }
    case 'nul':
      put(holder, key, typeof here === 'string' ? `${here.slice(0, 1)}\u0000${here.slice(1)}` : 'a\u0000b');
      return `nul in ${key}`;
    case 'type':
      m.type = pick(types);
      return `type=${m.type}`;
  }
}

const RAW = [
  (line: string) => line.slice(0, -1),
  (line: string) => `{"type":"hello",${line.slice(1)}`,
  (line: string) => `[${line}]`,
  (line: string) => line.replace(/(.*:)-?\d+(\.\d+)?/, '$1NaN'),
];

const SEEDS = [1, 2, 3, 4, 5, 6];
const MUTANTS = 2;
const NOT_PYTHON = process.platform === 'win32' ? 'the check is the same on both systems and this suite runs no Python on Windows' : false;

test(`the shell takes a renderer line exactly when its kinds, required keys, enum and const fit its definition, and takes every line validate.py takes, and validate.py refuses each NUL in a string with a byte limit: each a2c example and invalid example, ${SEEDS.length} seeds x ${MUTANTS} mutants and a NUL in each string of each example line`, { skip: NOT_PYTHON }, () => {
  const examples = files.filter((f) => f.startsWith('avatar-to-companion')).flatMap((file) =>
    readFileSync(join(EXAMPLES, file), 'utf8').split('\n').filter((l) => l !== '').map((line, n) => ({ label: `${file}:${n + 1}`, line })));
  const invalid = readdirSync(join(EXAMPLES, 'invalid')).filter((f) => f.startsWith('a2c-')).sort().flatMap((file) =>
    readFileSync(join(EXAMPLES, 'invalid', file), 'utf8').split('\n').filter((l) => l !== '').map((line, n) => ({ label: `invalid/${file}:${n + 1}`, line })));
  const values: Json[] = [], keys = new Set(['extra']), types = new Set(['', 'Hello', '__proto__', 'constructor', 'set_character']);
  for (const { line } of examples) {
    const m = JSON.parse(line) as { [key: string]: Json };
    types.add(m.type as string);
    const all: Array<[Holder, string | number]> = [];
    slots(m, all);
    for (const [holder, key] of all) {
      values.push((holder as Record<string | number, Json>)[key]!);
      if (typeof key === 'string') keys.add(key);
    }
  }
  const cases = [...examples, ...invalid];
  for (const seed of SEEDS) {
    const rnd = seeded(seed);
    for (const { label, line } of examples) {
      for (let k = 0; k < MUTANTS; k += 1) {
        const m = JSON.parse(line) as { [key: string]: Json }, did: string[] = [];
        for (let n = 1 + Math.floor(rnd() * 3); n > 0; n -= 1) did.push(mutate(m, rnd, values, [...keys], [...types]));
        let text = JSON.stringify(m);
        if (rnd() < 0.05) {
          const r = Math.floor(rnd() * RAW.length);
          text = RAW[r]!(text);
          did.push(`raw ${r}`);
        }
        cases.push({ label: `seed ${seed} ${label} #${k}: ${did.join('; ')}`, line: text });
      }
    }
  }
  // Each string of each example line with a NUL put in, alone.
  const nulFrom = cases.length;
  for (const { label, line } of examples) {
    const count: Array<[Holder, string | number]> = [];
    slots(JSON.parse(line) as Json, count);
    for (let i = 0; i < count.length; i += 1) {
      const m = JSON.parse(line) as Json, all: Array<[Holder, string | number]> = [];
      slots(m, all);
      const [holder, key] = all[i]!, here = (holder as Record<string | number, Json>)[key];
      if (typeof here !== 'string' || key === 'type') continue;
      put(holder, key, `${here.slice(0, 1)}\u0000${here.slice(1)}`);
      cases.push({ label: `${label} nul in ${key}`, line: JSON.stringify(m) });
    }
  }
  // Stdin from a file: spawnSync's input over its socketpair now and then stops short on macOS, leaving the child waiting forever.
  const dir = mkdtempSync(join(tmpdir(), 'c3-oracle-')), linesPath = join(dir, 'lines');
  let run: SpawnSyncReturns<string>;
  try {
    writeFileSync(linesPath, cases.map((c) => `${c.line}\n`).join(''));
    const stdin = openSync(linesPath, 'r');
    try {
      run = spawnSync('python3', ['-I', '-c', ORACLE, REPO], { stdio: [stdin, 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 1 << 26, timeout: 60_000 });
    } finally {
      closeSync(stdin);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(run.error === undefined, (run.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
    ? `the Python oracle did not finish within 60 s; its stderr:\n${run.stderr}` : `the Python oracle failed: ${run.error}\n${run.stderr}`);
  assert.equal(run.status, 0, run.stderr);
  const verdicts = run.stdout.trim().split('\n').map((l) => JSON.parse(l) as [string[], string[], Array<[string, boolean]>]);
  assert.equal(verdicts.length, cases.length);
  const wrong: string[] = [], nulMissed: string[] = [], tally = { both: 0, validateOnly: 0, taken: 0, nulOwed: 0 };
  for (const [i, { label, line }] of cases.entries()) {
    const [full, shape, owed] = verdicts[i]!, m = decodeLine(line), takes = m !== null && a2cProblem(m) === null;
    if (takes !== (shape.length === 0) || (full.length === 0 && !takes)) {
      wrong.push(`${label}: shell ${takes ? 'takes' : 'refuses'}, validate.py ${full[0] ?? 'takes'}, kinds/keys/enum/const ${shape[0] ?? 'fit'}\n  ${line.slice(0, 300)}`);
    }
    tally[full.length === 0 ? 'taken' : takes ? 'validateOnly' : 'both'] += 1;
    if (i < nulFrom) continue;
    for (const [problem, anyOf] of owed) {
      if (anyOf ? full.length === 0 : !full.includes(problem)) nulMissed.push(`${label}: validate.py ${full[0] ?? 'takes'}, owes '${problem}'`);
      if (!anyOf) tally.nulOwed += 1;
    }
  }
  assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} of ${cases.length} lines disagree`);
  assert.deepEqual(nulMissed.slice(0, 5), [], `${nulMissed.length} NULs in byte-limited strings not refused`);
  assert.ok(tally.both > 1000 && tally.validateOnly > 150 && tally.taken > 500 && tally.nulOwed > 300, JSON.stringify(tally));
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
