// The Windows preview transport (src/main/preview/pipe.ts) over a fake link and a fake of its addon (native/win/preview.cpp).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AvatarHello } from '../src/common/c3.ts';
import type { C2aMessage } from '../src/common/c3.generated.ts';
import { type Adapter, type GpuDevice, PipeTransport, type WinAddon } from '../src/main/preview/pipe.ts';
import { PreviewSession, type PreviewSelection, type PreviewSurface } from '../src/main/preview/session.ts';
import type { LinkEvent } from '../src/main/renderer/link.ts';
import { settle } from './wait.ts';

type Message = Record<string, unknown>;

const LUID = '00000000:0001a2b3';
const ADAPTER: Adapter = { luid: LUID, vendorId: 0x10de, deviceId: 0x2684, subSysId: 0x16f310de, revision: 0xa1, software: false };
const WARP: Adapter = { luid: '00000000:00009999', vendorId: 0x1414, deviceId: 0x8c, subSysId: 0, revision: 0, software: true };
const GPU: GpuDevice = { vendorId: ADAPTER.vendorId, deviceId: ADAPTER.deviceId, subSysId: ADAPTER.subSysId, revision: ADAPTER.revision };

/** The desktop renderer's link and the addon as an efw with process `pid` drives them. */
class FakeEfw implements WinAddon {
  hello: AvatarHello | null = null;
  /** The renderer the shell started. */
  child: number | undefined;
  opened: number[] = [];
  written: Message[] = [];
  closed: number[] = [];
  adapterList: Adapter[] = [WARP, ADAPTER];
  private listener: ((e: LinkEvent) => void) | null = null;
  on(listener: (e: LinkEvent) => void): () => void {
    this.listener = listener;
    return () => {};
  }
  send(m: C2aMessage): boolean {
    assert.ok(m.type === 'preview');
    this.written.push(m.message);
    return this.hello !== null;
  }
  openProcess(pid: number): number {
    this.opened.push(pid);
    return 9000 + pid;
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
  watchBlur(): void {}
  setBlur(): void {}
  connect(pid: number, child = pid): void {
    this.hello = { pid } as AvatarHello;
    this.child = child;
  }
  says(...messages: Message[]): void {
    for (const message of messages) this.listener!({ kind: 'message', message: { v: 1, type: 'preview', message } });
  }
  end(): void {
    this.hello = null;
    this.listener!({ kind: 'lost', reason: 'EOF' });
  }
  ops(): unknown[] {
    return this.written.map((m) => m.op ?? m.event);
  }
}

interface Got { message: Message; surface: PreviewSurface | null; sequence: number }

function transport() {
  const efw = new FakeEfw();
  const t = new PipeTransport({ addon: efw, link: efw, pid: () => efw.child, gpu: async () => GPU, log: () => {} });
  const got: Got[] = [];
  const listen = (message: Message, surface: PreviewSurface | null, sequence: number) => { got.push({ message, surface, sequence }); };
  return { t, efw, got, listen };
}

const hello = (luid = LUID) => ({ event: 'hello', luid });
const ring = (n: number, slots = [4, 8, 12]) => ({ event: 'ring', ring: n, width: 480, height: 576, slots });
const frame = (sequence: number, r: number, slot: number) => ({ event: 'frame', sequence, ring: r, slot, load_id: 1 });

test('a hello on one of several adapters that show the GPU process\'s card connects, and gets what was sent before it', async () => {
  const { t, efw, listen } = transport();
  efw.adapterList = [ADAPTER, { ...ADAPTER, luid: '00000000:00035e59' }, { ...ADAPTER, luid: '00000000:0003335a' }, WARP];
  t.start(listen);
  assert.equal(t.send({ op: 'view' }), true);
  assert.equal(t.send({ op: 'load' }), true);
  efw.connect(1);
  efw.says(hello('00000000:00035e59'));
  await settle();
  assert.deepEqual(efw.ops(), ['connected', 'view', 'load']);
  t.stop();
  assert.deepEqual(efw.ops().at(-1), 'disconnected');
});

test('a hello of a process that is not the renderer started here opens nothing and connects no preview', async () => {
  const { t, efw, got, listen } = transport();
  t.start(listen);
  efw.connect(7, 1);
  efw.says(hello(), ring(1), frame(1, 1, 0));
  await settle();
  assert.deepEqual([efw.opened, efw.ops(), got], [[], [], []]);
  efw.end();
  efw.connect(1);
  efw.says(hello());
  await settle();
  assert.deepEqual([efw.opened, efw.ops()], [[1], ['connected']]);
});

test('the end of the link ends the started connection with one `disconnected` and closes the old efw\'s handles', async () => {
  const { t, efw, got, listen } = transport();
  t.start(listen);
  efw.connect(1);
  efw.says(hello());
  await settle();
  efw.says(ring(1));
  efw.end();
  await settle();
  assert.deepEqual(got.map((g) => g.message), [{ event: 'disconnected' }]);
  assert.deepEqual(efw.closed.sort(), [1004, 1008, 1012, 9001]);
  efw.connect(2);
  efw.says(hello());
  await settle();
  assert.deepEqual(efw.ops(), ['connected'], 'no connected until the page starts again');
  t.start(listen);
  assert.deepEqual(efw.ops(), ['connected', 'connected']);
});

test('under the session, a frame of an older ring is acked and not drawn', async () => {
  const { t, efw } = transport();
  const drawn: PreviewSurface[] = [];
  const presenter = { active: true, clear() {}, present(surface: PreviewSurface, done: (d: boolean) => void) { drawn.push(surface); done(true); } };
  const s = new PreviewSession<PreviewSurface>({ transport: t, presenter, log: () => {} });
  const loaded = s.load(selection());
  efw.connect(1);
  efw.says(hello());
  await settle();
  const load = efw.written.find((m) => m.op === 'load')!;
  efw.says(ring(1), ring(2), { ...frame(3, 1, 0), load_id: load.load_id });
  assert.equal(drawn.length, 0);
  assert.deepEqual(efw.written.at(-1)!, { op: 'ack', sequence: 3 });
  efw.says({ ...frame(4, 2, 1), load_id: load.load_id });
  await loaded;
  assert.equal(drawn[0]!.handle.readBigUInt64LE(), 1008n);
  assert.deepEqual(efw.written.at(-1)!, { op: 'ack', sequence: 4 });
});

const selection = (): PreviewSelection => ({ package: 'C:\\lib\\packages\\si\\1.0.0.acchar', overlay: null, character: 'si', clip: null, expression: null,
  appearance: null, request: 0, modSettings: null, loop: false, stage: false });

test('a page opened after the renderer was found on another card is told so', async () => {
  const { t, efw } = transport();
  efw.connect(1);
  efw.says(hello(WARP.luid));
  await settle();
  const presenter = { active: true, clear() {}, present() {} };
  const s = new PreviewSession<PreviewSurface>({ transport: t, presenter, log: () => {} });
  for (let i = 0; i < 2; i += 1) await assert.rejects(s.load(selection()), { code: 'preview_adapter_mismatch' });
  s.disconnect();
});

test('dragging and sliding before the renderer is ready leave only where they ended', async () => {
  const { t, efw, listen } = transport();
  t.start(listen);
  t.send({ op: 'load' });
  for (let turn = 0; turn < 40; turn += 1) {
    assert.equal(t.send({ op: 'view', turn }), true);
    assert.equal(t.send({ op: 'volume', gain: turn / 40 }), true);
  }
  assert.equal(t.send({ op: 'camera', on: true }), true);
  efw.connect(1);
  efw.says(hello());
  await settle();
  assert.deepEqual(efw.written, [{ event: 'connected' }, { op: 'load' }, { op: 'view', turn: 39 }, { op: 'volume', gain: 39 / 40 }, { op: 'camera', on: true }]);
});
