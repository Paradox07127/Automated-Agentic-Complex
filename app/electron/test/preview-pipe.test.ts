// The Windows preview transport (src/main/preview/pipe.ts) over a fake of its addon (native/win/preview.cpp).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Adapter, type GpuDevice, type PipeAddon, PipeTransport } from '../src/main/preview/pipe.ts';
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
  onData: ((connection: number, data: Buffer | null) => void) | null = null;
  current = 0;
  private next = 0;
  written: { connection: number; message: Message }[] = [];
  closed: number[] = [];
  adapterList: Adapter[] = [WARP, ADAPTER];
  listen(name: string, onData: (connection: number, data: Buffer | null) => void): boolean {
    this.name = name;
    this.onData = onData;
    return true;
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

function transport() {
  const pipe = new FakePipe();
  const t = new PipeTransport({ addon: pipe, name: '\\\\.\\pipe\\agentic-complex-x-preview-1', gpu: async () => GPU, log: () => {} });
  const got: Got[] = [];
  const listen = (message: Message, surface: PreviewSurface | null, sequence: number) => { got.push({ message, surface, sequence }); };
  return { t, pipe, got, listen };
}

const hello = (luid = LUID) => ({ event: 'hello', luid });
const ring = (n: number, slots = [4, 8, 12]) => ({ event: 'ring', ring: n, width: 480, height: 576, slots });
const frame = (sequence: number, r: number, slot: number) => ({ event: 'frame', sequence, ring: r, slot, load_id: 1 });

test('a hello on one of several adapters that show the GPU process\'s card connects', async () => {
  const { t, pipe, listen } = transport();
  pipe.adapterList = [ADAPTER, { ...ADAPTER, luid: '00000000:00035e59' }, { ...ADAPTER, luid: '00000000:0003335a' }, WARP];
  t.start('s', listen);
  pipe.lines(pipe.connect(), hello('00000000:00035e59'));
  await settle();
  assert.deepEqual(pipe.ops(), ['connected']);
});

test('a line longer than the add-on takes, 8192 bytes, is refused whole', () => {
  const { t, pipe, listen } = transport();
  pipe.connect();
  t.start('s', listen);
  assert.equal(t.send('字'.repeat(2731)), false);
  assert.equal(t.send('"' + 'x'.repeat(8190) + '"'), true);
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

const selection = (): PreviewSelection => ({ package: 'C:\\lib\\packages\\si\\1.0.0.acchar', overlay: null, character: 'si', clip: null, expression: null, rate: 1,
  appearance: null, request: 0, modSettings: null, loop: false });
