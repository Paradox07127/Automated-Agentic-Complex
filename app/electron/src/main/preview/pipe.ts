// The preview's transport on Windows: C3 `preview` messages over the desktop renderer's link, the hello's adapter checked against
// the GPU process's before `connected`. To the session it is what the macOS addon is.
import { isObject } from '../../common/json.ts';
import type { HostLink } from '../renderer/link.ts';
import type { PreviewSurface, PreviewTransport } from './session.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

/** native/win/preview.cpp. Handles are numbers: this process's, or the efw's in `duplicate`. */
export interface WinAddon {
  /** `OpenProcess(PROCESS_DUP_HANDLE)`; null when it fails. */
  openProcess(pid: number): number | null;
  /** `handle` of `process` duplicated into this process; null when it fails. */
  duplicate(process: number, handle: number): number | null;
  close(handle: number): void;
  /** The DXGI adapters, `luid` as `<HighPart>:<LowPart>` in 8 lower-case hex digits each. */
  adapters(): Adapter[];
  /** From now on remembers the last window of another process that took the foreground, and gives it that back at once from
   *  an unfocusable (WS_EX_NOACTIVATE) window of this process that took it; false when it cannot. Once, on the main thread. */
  watchForeground(): boolean;
  /** While `window` (an HWND of this process) holds the foreground, gives it to the window `watchForeground` saw last, when
   *  that one is still shown; whether it did. */
  giveForeground(window: number): boolean;
  /** Calls `onChange` soon and at each change with whether Windows blurs what is behind a window: while its transparency effects
   *  are on and energy saver is off. Never on Windows 10, which cannot. */
  watchBlur(onChange: (can: boolean) => void): void;
  /** MacAddon's. */
  setBlur(nativeWindowHandle: Buffer, json: string): void;
}

export interface Adapter {
  luid: string;
  vendorId: number;
  deviceId: number;
  subSysId: number;
  revision: number;
  software: boolean;
}

export type GpuDevice = Pick<Adapter, 'vendorId' | 'deviceId' | 'subSysId' | 'revision'>;

/** Sends kept before a usable hello: the efw takes seconds to start, and the page sends `view` and `load` at once. */
const MAX_PENDING = 16;
/** Each of these replaces the one before it. */
const STATES = new Set<unknown>(['view', 'volume', 'look', 'camera', 'rate']);
const SLOTS = 3;

type Json = Record<string, unknown>;
const isSize = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 240 && (v as number) <= 4096;
const isHandle = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

/** `app.getGPUInfo('complete')`'s active device (the basic info marks none active); null without one. Chromium reports the ids
 *  as signed 32-bit integers, DXGI as unsigned ones. */
export function activeDevice(info: unknown): GpuDevice | null {
  const devices = isObject(info) && Array.isArray(info.gpuDevice) ? info.gpuDevice : [];
  const d: unknown = devices.find((x: unknown) => isObject(x) && x.active === true);
  if (!isObject(d)) return null;
  const ids = [d.vendorId, d.deviceId, d.subSysId, d.revision];
  if (!ids.every((n) => Number.isInteger(n))) return null;
  const [vendorId, deviceId, subSysId, revision] = ids.map((n) => (n as number) >>> 0) as [number, number, number, number];
  return { vendorId, deviceId, subSysId, revision };
}

const cardIds = (d: GpuDevice): string => [d.vendorId, d.deviceId, d.subSysId, d.revision].join('/');

/** True when the hardware adapter at `luid` shows `active`'s card. Chromium names its GPU by PCI ids alone, and DXGI lists one
 *  card once per virtual display driver on it (under one LUID each), so every LUID with those ids counts. */
const sameAdapter = (active: GpuDevice, adapters: Adapter[], luid: unknown): boolean =>
  adapters.some((a) => !a.software && a.luid === luid && cardIds(a) === cardIds(active));

interface Ring {
  id: number;
  width: number;
  height: number;
  handles: number[];
}

/** The efw whose hello came last, until its link ends. */
interface Peer {
  process: number | null;
  ring: Ring | null;
  adapter: 'checking' | 'same' | 'other';
}

interface PipeTransportOptions {
  addon: WinAddon;
  link: Pick<HostLink, 'on' | 'send' | 'hello'>;
  /** The renderer this shell started. */
  pid(): number | undefined;
  /** The GPU process's device once it has reported one (`gpu-info-update`); null without one. */
  gpu(): Promise<GpuDevice | null>;
  log(line: string): void;
}

export class PipeTransport implements PreviewTransport<PreviewSurface> {
  private readonly options: PipeTransportOptions;
  private peer: Peer | null = null;
  private receiver: ((message: Json, surface: PreviewSurface | null, sequence: number) => void) | null = null;
  private pending: Json[] = [];
  /** Bumped by start and stop; a disconnect of an older connection is not delivered. */
  private generation = 0;

  constructor(options: PipeTransportOptions) {
    this.options = options;
    options.link.on((e) => {
      if (e.kind === 'message' && e.message.type === 'preview') this.message(e.message.message);
      else if (e.kind === 'lost') this.lost();
    });
  }

  start(onMessage: (message: Json, surface: PreviewSurface | null, sequence: number) => void): void {
    this.generation += 1;
    this.receiver = onMessage;
    this.pending = [];
    if (this.peer?.adapter === 'same') this.write({ event: 'connected' });
    else if (this.peer?.adapter === 'other') {
      // What the caller sends behind start is taken, so its load ends with this reason.
      const generation = this.generation;
      queueMicrotask(() => { if (generation === this.generation) this.endStarted('preview_adapter_mismatch'); });
    }
  }

  send(message: Json): boolean {
    if (!this.receiver) return false;
    if (this.peer?.adapter === 'same') return this.write(message);
    if (STATES.has(message.op)) this.pending = this.pending.filter((m) => m.op !== message.op);
    if (this.pending.length === MAX_PENDING) return false;
    this.pending.push(message);
    return true;
  }

  stop(): void {
    this.generation += 1;
    if (this.receiver && this.peer?.adapter === 'same') this.write({ event: 'disconnected' });
    this.receiver = null;
    this.pending = [];
    // The efw frees the ring on `disconnected`; the handles here would keep its textures.
    if (this.peer) this.closeRing(this.peer);
  }

  private write(message: Json): boolean {
    return this.options.link.send({ v: 1, type: 'preview', message });
  }

  private message(message: Json): void {
    if (message.event === 'hello') return this.hello(message);
    const peer = this.peer;
    if (!this.receiver || peer?.adapter !== 'same') return;
    if (message.event === 'ring') return this.ring(peer, message);
    if (message.event === 'frame') return this.frame(peer, message);
    this.receiver(message, null, 0);
  }

  private hello(message: Json): void {
    this.lost();
    // The handles of the preview's textures are duplicated out of this process: only out of the one started here.
    const { pid } = this.options.link.hello!;
    if (pid !== this.options.pid()) return this.options.log(`character preview refused: hello pid=${pid} is not the renderer pid=${this.options.pid()}`);
    const peer: Peer = { process: this.options.addon.openProcess(pid), ring: null, adapter: 'checking' };
    this.peer = peer;
    const mismatch = (gpu: string) => {
      peer.adapter = 'other';
      this.options.log(`AAC_PREVIEW_ADAPTER_MISMATCH hello_luid=${String(message.luid)} gpu=${gpu}`);
      this.endStarted('preview_adapter_mismatch');
    };
    void this.options.gpu().then((gpu) => {
      if (this.peer !== peer) return;
      const adapters = this.options.addon.adapters();
      if (gpu === null || !sameAdapter(gpu, adapters, message.luid)) {
        const listed = adapters.map((a) => `${a.luid}=${cardIds(a)}${a.software ? '(software)' : ''}`);
        return mismatch(`${gpu && cardIds(gpu)} adapters=${listed.join(',')}`);
      }
      peer.adapter = 'same';
      this.options.log(`character preview adapter luid=${String(message.luid)} gpu=${cardIds(gpu)} (the GPU process's and the efw's)`);
      if (!this.receiver) return;
      this.write({ event: 'connected' });
      for (const kept of this.pending) this.write(kept);
      this.pending = [];
    }, (e: unknown) => {
      if (this.peer === peer) mismatch(`unknown: ${errorText(e)}`);
    });
  }

  private ring(peer: Peer, message: Json): void {
    this.closeRing(peer);
    const { ring, width, height, slots } = message;
    if (!isHandle(ring) || !isSize(width) || !isSize(height) || !Array.isArray(slots) || slots.length !== SLOTS || !slots.every(isHandle)
      || peer.process === null) return;
    const handles: number[] = [];
    for (const slot of slots) {
      const handle = this.options.addon.duplicate(peer.process, slot);
      if (handle === null) {
        for (const h of handles) this.options.addon.close(h);
        this.options.log(`character preview ring=${ring} handles not duplicated`);
        return;
      }
      handles.push(handle);
    }
    peer.ring = { id: ring, width, height, handles };
  }

  /** Delivers the frame with its slot's surface; a frame of no current ring goes without one, so the session acks and drops it. */
  private frame(peer: Peer, message: Json): void {
    const { sequence, slot } = message;
    if (!Number.isSafeInteger(sequence) || (sequence as number) < 0) return;
    const ring = peer.ring;
    const current = ring !== null && message.ring === ring.id && Number.isInteger(slot) && (slot as number) >= 0 && (slot as number) < SLOTS;
    this.receiver!(message, current ? surfaceOf(ring, slot as number) : null, sequence as number);
  }

  private closeRing(peer: Peer): void {
    for (const h of peer.ring?.handles ?? []) this.options.addon.close(h);
    peer.ring = null;
  }

  /** The efw is gone. */
  private lost(): void {
    const peer = this.peer;
    if (peer === null) return;
    this.closeRing(peer);
    if (peer.process !== null) this.options.addon.close(peer.process);
    this.peer = null;
    this.endStarted();
  }

  /** The started connection ends with one `disconnected`, `reason` the page's when it is not the service's going away. */
  private endStarted(reason?: string): void {
    const receiver = this.receiver, generation = this.generation;
    if (!receiver) return;
    this.receiver = null;
    this.pending = [];
    const message = reason === undefined ? { event: 'disconnected' } : { event: 'disconnected', reason };
    // As the macOS addon delivers it: after the call that caused it, so a start's caller has seen start return.
    queueMicrotask(() => { if (generation === this.generation) receiver(message, null, 0); });
  }
}

function surfaceOf(ring: Ring, slot: number): PreviewSurface {
  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(BigInt(ring.handles[slot]!));
  return { handle, width: ring.width, height: ring.height };
}
