// The Windows preview transport (src/main/preview/pipe.ts) over a fake of its addon (native/win/preview.cpp), alone and under
// the session: lines of the pipe, sends kept until a hello on the GPU process's adapter, a new hello or the efw's end as one
// `disconnected`, the ring's handles and the frames of an older ring.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BridgeFailure } from '../src/common/bridge.ts';
import { type Adapter, type GpuDevice, MAX_LINE, type PipeAddon, PipeTransport } from '../src/main/preview/pipe.ts';
import { PreviewSession, type PreviewSelection, type PreviewSurface } from '../src/main/preview/session.ts';
import { settle } from './wait.ts';

type Message = Record<string, unknown>;

const LUID = '00000000:0001a2b3';
const ADAPTER: Adapter = { luid: LUID, vendorId: 0x10de, deviceId: 0x2684, subSysId: 0x16f310de, revision: 0xa1, software: false };
const WARP: Adapter = { luid: '00000000:00009999', vendorId: 0x1414, deviceId: 0x8c, subSysId: 0, revision: 0, software: true };
const GPU: GpuDevice = { vendorId: ADAPTER.vendorId, deviceId: ADAPTER.deviceId, subSysId: ADAPTER.subSysId, revision: ADAPTER.revision };

/** The addon as the I/O thread would drive it: each connect a new connection, the last one current. */
class FakePipe implements PipeAddon {
  name = '';
  listens = 0;
  listenOk = true;
  onData: ((connection: number, data: Buffer | null) => void) | null = null;
  current = 0;
  private next = 0;
  written: { connection: number; message: Message }[] = [];
  closed: number[] = [];
  adapterList: Adapter[] = [WARP, ADAPTER];
  listen(name: string, onData: (connection: number, data: Buffer | null) => void): boolean {
    this.name = name;
    this.listens += 1;
    this.onData = onData;
    return this.listenOk;
  }
  write(connection: number, line: string): boolean {
    if (connection !== this.current) return false;
    this.written.push({ connection, message: JSON.parse(line) as Message });
    return true;
  }
  openClient(connection: number): number | null {
    return 9000 + connection;
  }
  duplicate(process: number, handle: number): number | null {
    return process > 0 ? handle + 1000 : null;
  }
  close(handle: number): void {
    this.closed.push(handle);
  }
  adapters(): Adapter[] {
    return this.adapterList;
  }
  watchForeground(): boolean {
    return false;
  }
  giveForeground(): boolean {
    return false;
  }
  connect(): number {
    return this.current = ++this.next;
  }
  lines(connection: number, ...lines: (Message | string)[]): void {
    this.onData!(connection, Buffer.from(lines.map((l) => `${typeof l === 'string' ? l : JSON.stringify(l)}\n`).join('')));
  }
  end(connection: number): void {
    this.current = 0;
    this.onData!(connection, null);
  }
  ops(): unknown[] {
    return this.written.map((w) => w.message.op ?? w.message.event);
  }
}

interface Got { message: Message; surface: PreviewSurface | null; sequence: number }

function transport(gpu: GpuDevice | null | (() => Promise<GpuDevice | null>) = GPU) {
  const pipe = new FakePipe(), logs: string[] = [];
  const t = new PipeTransport({ addon: pipe, name: '\\\\.\\pipe\\agentic-complex-x-preview-1',
    gpu: typeof gpu === 'function' ? gpu : async () => gpu, log: (line) => logs.push(line) });
  const got: Got[] = [];
  const listen = (message: Message, surface: PreviewSurface | null, sequence: number) => { got.push({ message, surface, sequence }); };
  return { t, pipe, got, listen, logs };
}

const hello = (luid = LUID) => ({ event: 'hello', luid });
const ring = (n: number, slots = [4, 8, 12]) => ({ event: 'ring', ring: n, width: 480, height: 576, slots });
const frame = (sequence: number, r: number, slot: number) => ({ event: 'frame', sequence, ring: r, slot, load_id: 1 });

test('a start after a usable hello sends `connected` at once; stop sends `disconnected` and nothing more reaches the page', async () => {
  const { t, pipe, got, listen } = transport();
  t.rendezvous();
  const c = pipe.connect();
  pipe.lines(c, hello());
  await settle();
  pipe.lines(c, { event: 'stats' });
  assert.equal(got.length, 0, 'not started');
  t.start('s', listen);
  assert.deepEqual(pipe.ops(), ['connected']);
  t.stop();
  assert.deepEqual(pipe.ops(), ['connected', 'disconnected']);
  assert.equal(t.send('{"op":"load"}'), false);
  pipe.lines(c, { event: 'loaded' });
  await settle();
  assert.equal(got.length, 0);
});

test('a hello on one of several adapters that show the GPU process\'s card connects', async () => {
  const { t, pipe, listen } = transport();
  pipe.adapterList = [ADAPTER, { ...ADAPTER, luid: '00000000:00035e59' }, { ...ADAPTER, luid: '00000000:0003335a' }, WARP];
  t.start('s', listen);
  pipe.lines(pipe.connect(), hello('00000000:00035e59'));
  await settle();
  assert.deepEqual(pipe.ops(), ['connected']);
});

test('under the session, an adapter mismatch fails the load with the page\'s reason', async () => {
  const { t, pipe } = transport({ ...GPU, deviceId: 1 });
  const presenter = { active: true, clear() {}, present() {} };
  const s = new PreviewSession<PreviewSurface>({ transport: t, service: t.rendezvous()!, presenter, log: () => {} });
  const loaded = s.load(selection());
  pipe.lines(pipe.connect(), hello());
  await assert.rejects(loaded, new BridgeFailure('preview_adapter_mismatch', ''));
});

test('a new hello ends the started connection with one `disconnected` and closes the old efw\'s handles', async () => {
  const { t, pipe, got, listen } = transport();
  t.start('s', listen);
  const c = pipe.connect();
  pipe.lines(c, hello());
  await settle();
  pipe.lines(c, ring(1));
  pipe.lines(c, hello());
  await settle();
  assert.deepEqual(got.map((g) => g.message), [{ event: 'disconnected' }]);
  assert.deepEqual(pipe.closed.sort(), [1004, 1008, 1012, 9001]);
  assert.deepEqual(pipe.ops(), ['connected'], 'no connected until the page starts again');
  t.start('s', listen);
  assert.deepEqual(pipe.ops(), ['connected', 'connected']);
  // The efw's end, then a restarted efw on the next connection.
  pipe.end(c);
  await settle();
  assert.deepEqual(got.map((g) => g.message.event), ['disconnected', 'disconnected']);
  t.start('s', listen);
  const d = pipe.connect();
  pipe.lines(d, hello());
  await settle();
  assert.deepEqual(pipe.written.at(-1), { connection: d, message: { event: 'connected' } });
  pipe.lines(c, { event: 'loaded' });
  pipe.end(c);
  await settle();
  assert.equal(got.length, 2, 'the old connection is gone');
});

test('under the session, a frame of an older ring is acked and not drawn', async () => {
  const { t, pipe } = transport();
  const drawn: PreviewSurface[] = [];
  const presenter = { active: true, clear() {}, present(surface: PreviewSurface, done: (d: boolean) => void) { drawn.push(surface); done(true); } };
  const s = new PreviewSession<PreviewSurface>({ transport: t, service: t.rendezvous()!, presenter, log: () => {} });
  const loaded = s.load(selection());
  const c = pipe.connect();
  pipe.lines(c, hello());
  await settle();
  const load = pipe.written.find((w) => w.message.op === 'load')!.message;
  pipe.lines(c, ring(1), ring(2), { ...frame(3, 1, 0), load_id: load.load_id });
  assert.equal(drawn.length, 0);
  assert.deepEqual(pipe.written.at(-1)!.message, { op: 'ack', sequence: 3 });
  pipe.lines(c, { ...frame(4, 2, 1), load_id: load.load_id });
  await loaded;
  assert.equal(drawn[0]!.handle.readBigUInt64LE(), 1008n);
  assert.deepEqual(pipe.written.at(-1)!.message, { op: 'ack', sequence: 4 });
});

test('lines: one split over reads is joined, a longer one than 8192 bytes is dropped up to its newline, a non-object line is dropped', async () => {
  const { t, pipe, got, listen } = transport();
  t.start('s', listen);
  const c = pipe.connect();
  pipe.lines(c, hello());
  await settle();
  const half = JSON.stringify({ event: 'loaded', clip: 'wave' });
  pipe.onData!(c, Buffer.from(half.slice(0, 9)));
  pipe.onData!(c, Buffer.from(`${half.slice(9)}\n`));
  const long = (n: number) => JSON.stringify({ event: 'stats', pad: 'x'.repeat(n - 26) });
  assert.equal(Buffer.byteLength(long(MAX_LINE)), MAX_LINE);
  pipe.lines(c, long(MAX_LINE));
  // 8193 bytes in two reads, the rest of the line after them dropped too, then the next line.
  const over = long(MAX_LINE + 1);
  pipe.onData!(c, Buffer.from(over.slice(0, 5000)));
  pipe.onData!(c, Buffer.from(over.slice(5000)));
  pipe.onData!(c, Buffer.from('{"event":"loaded","clip":"lost"}\n{"event":"loaded","clip":"next"}\n'));
  pipe.lines(c, '[1]', 'nope', '', '"x"', { event: 'completed' });
  assert.deepEqual(got.map((g) => [g.message.event, g.message.clip]), [['loaded', 'wave'], ['stats', undefined], ['loaded', 'next'], ['completed', undefined]]);
  assert.equal(t.send('x'.repeat(MAX_LINE + 1)), false);
});

const selection = (): PreviewSelection => ({ package: 'C:\\lib\\packages\\si\\1.0.0.acchar', overlay: null, character: 'si', clip: null, expression: null, rate: 1,
  appearance: null, request: 0, modSettings: null, loop: false });
