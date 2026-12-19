// C3 as the Companion speaks it: the NDJSON framing, the messages this shell reads
// and sends, the Companion's hello and the heartbeat watchdog. Sockets and processes are src/main's.
import errors from '../../../../protocol/errors/errors.json' with { type: 'json' };
import { isObject } from './json.ts';
import { current } from './settings.ts';

/** The longest line in bytes, its `\n` included; a longer one closes the connection. */
export const MAX_LINE = 65536;
export const PROTOCOL = 1;

/** Every message has `v` 1 and a `type`; unknown fields are kept and ignored. */
export interface C3Message { v: 1; type: string; [field: string]: unknown }

export interface AvatarHello extends C3Message {
  type: 'hello';
  role: 'avatar';
  pid: number;
  protocol: number;
  character?: string;
  appearance?: string;
  appearances?: { id: string; name: string }[];
  capabilities: string[];
  build?: Record<string, unknown>;
  /** The character it was launched with and did not load, `character` being the one it loaded instead. */
  fallback?: { requested: string; code: string; detail?: string };
}

/** A failure as every layer passes it (protocol/errors/README.md): `code` from protocol/errors/errors.json, `detail` the
 *  original text for diagnosis. */
export interface Failure { code: string; detail?: string }

/** The longest `detail` in characters. */
export const MAX_DETAIL: number = errors.detail_max;

/** `v` as a `detail`: a string of 1 to MAX_DETAIL characters, else undefined. */
export const detailOf = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' && [...v].length <= MAX_DETAIL ? v : undefined;

/** The failure of a message whose `reason` is its code (`character_change_failed`, the preview's `error` event); null without
 *  a reason. A `detail` that is not one is left out. */
export function failureOf(m: Record<string, unknown>): Failure | null {
  if (typeof m.reason !== 'string' || m.reason === '') return null;
  const detail = detailOf(m.detail);
  return { code: m.reason, ...(detail !== undefined && { detail }) };
}

/** The hello's `fallback`, null when it has none or it is not `{requested, code, detail?}`. */
export function helloFallback(hello: AvatarHello): (Failure & { requested: string }) | null {
  const f: unknown = hello.fallback;
  if (!isObject(f) || typeof f.requested !== 'string' || f.requested === '') return null;
  const failure = failureOf({ reason: f.code, detail: f.detail });
  return failure && { requested: f.requested, ...failure };
}

export interface Heartbeat extends C3Message { type: 'heartbeat'; seq: number; click_through: boolean; frames?: number; render?: string }
export interface Stats extends C3Message { type: 'stats'; fps: number; frame_ms_p95: number | null; gpu_ms: number | null;
  gpu_load: 'background' | 'settings' | null }

export interface ActionRow {
  id: string;
  name: string;
  section: string;
  duration: number | null;
  trigger: string;
  required_reason: string | null;
  missing: string | null;
  media?: { bgm: boolean; face: boolean; camera: boolean };
  pose?: string;
  default_enabled?: boolean;
}

export interface Actions extends C3Message { type: 'actions'; character: string; actions: ActionRow[]; switches: Record<string, boolean>; error?: string }
export interface ActionPlayed extends C3Message { type: 'action_played'; play_id: string; id: string; phase: string; reason: string | null }

/**
 * What this shell always lists in its `hello`: it reads global hit capsules, watches heartbeats, reads and drives
 * actions and asks her to walk clear of its main window. A capability is added
 * here with the code that honours it.
 */
export const COMPANION_CAPABILITIES = ['capsules_global', 'watchdog', 'actions', 'keep_clear', 'action_loop', 'layers', 'mod_settings'];

const encoder = new TextEncoder();

/** The message as one line with its `\n`; throws when it would exceed MAX_LINE bytes. */
export function encodeLine(message: C3Message): string {
  const line = `${JSON.stringify(message)}\n`;
  if (encoder.encode(line).length > MAX_LINE) throw new Error(`C3 line over ${MAX_LINE} bytes: ${message.type}`);
  return line;
}

/** A line (without its `\n`) as a message; null when it is not a JSON object with `v` 1 and a string `type`. */
export function decodeLine(line: string): C3Message | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const m = value as Record<string, unknown>;
  return m.v === 1 && typeof m.type === 'string' ? m as C3Message : null;
}

export class LineTooLong extends Error {
  constructor() {
    super(`行超过 ${MAX_LINE} 字节`);
  }
}

/** Splits a byte stream into lines without their `\n`; a line over MAX_LINE throws LineTooLong (the reader then closes). */
export class LineFramer {
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private readonly decoder = new TextDecoder();

  append(chunk: Uint8Array): string[] {
    const lines: string[] = [];
    let start = 0;
    for (let nl = chunk.indexOf(0x0a); nl !== -1; nl = chunk.indexOf(0x0a, start)) {
      if (this.pendingBytes + nl - start + 1 > MAX_LINE) throw new LineTooLong();
      this.pending.push(chunk.subarray(start, nl));
      lines.push(this.take());
      start = nl + 1;
    }
    const rest = chunk.subarray(start);
    // The pending part plus its eventual `\n` would already exceed the limit.
    if (this.pendingBytes + rest.length >= MAX_LINE) throw new LineTooLong();
    if (rest.length > 0) {
      this.pending.push(rest.slice());
      this.pendingBytes += rest.length;
    }
    return lines;
  }

  private take(): string {
    const whole = new Uint8Array(this.pending.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of this.pending) {
      whole.set(p, at);
      at += p.length;
    }
    this.pending = [];
    this.pendingBytes = 0;
    return this.decoder.decode(whole);
  }
}

/** The avatar's `hello`, or null when the message is not one (rule: the first message must be it). */
export function avatarHello(m: C3Message): AvatarHello | null {
  if (m.type !== 'hello' || m.role !== 'avatar' || !Array.isArray(m.capabilities)) return null;
  return m as AvatarHello;
}

/** `traceEpoch` goes on the line when `capabilities` lists `trace`. */
export function companionHello(pid: number, build: Record<string, string>, capabilities: string[] = COMPANION_CAPABILITIES,
  traceEpoch?: number): C3Message {
  const hello: C3Message = { v: 1, type: 'hello', role: 'companion', pid, protocol: PROTOCOL, capabilities, build };
  if (capabilities.includes('trace')) hello.trace_epoch = traceEpoch;
  return hello;
}

/** `paused` 0 while hidden or paused, else `interactive` 60; `user_fps` and `battery_low` cap it. */
export function fpsTier(o: { paused: boolean; userFps: number; batteryLow: boolean }): C3Message {
  const tier = o.paused ? { tier: 'paused', fps: 0 } : { tier: 'interactive', fps: 60 };
  return { v: 1, type: 'fps_tier', ...tier, user_fps: o.userFps, battery_low: o.batteryLow };
}

/** Touch switches in config.json; a missing key keeps its settings.ts default, and any value but a boolean is false. */
export function touchSettings(saved: Record<string, unknown>): { regions: boolean; pat: boolean; pinch: boolean; greet: boolean } {
  const defaults = current({}, null).values;
  const bool = (key: string) => (saved[key] === undefined ? defaults[key] as boolean : saved[key] === true);
  return { regions: bool('touch_regions'), pat: bool('head_pat'), pinch: bool('cheek_pinch'), greet: bool('greet_on_resume') };
}

/** Heartbeat watchdog thresholds in seconds; for `startupGrace` after the renderer process started, firstHeartbeat and receiving
 *  are `startupScale` times as long. */
export const WATCHDOG = { firstHeartbeat: 10, receiving: 8.0, clickThrough: 10, stale: 0.3, renderStall: 4, startupGrace: 60, startupScale: 3 } as const;

export type WatchdogVerdict = { kill: 'first_heartbeat_timeout' | 'heartbeat_timeout' | 'render_stall' } | { log: 'stale' | 'resumed' } | null;

/** Heartbeat watchdog for one connection. Use seconds from a single clock. */
export class Watchdog {
  private helloAt: number;
  private readonly startedAt: number | null;
  private last: { at: number; clickThrough: boolean } | null = null;
  private stale = false;
  private frames = 0;
  private active = false;
  private progressAt: number;

  /** `startedAt`: when the renderer process started; null without a known start, which has no startup grace. */
  constructor(helloAt: number, startedAt: number | null = null) {
    this.helloAt = helloAt;
    this.startedAt = startedAt;
    this.progressAt = helloAt;
  }

  /** Returns 'resumed' when it ends a stale gap that was logged. */
  heartbeat(h: Heartbeat, now: number): WatchdogVerdict {
    this.last = { at: now, clickThrough: h.click_through };
    if (Number.isInteger(h.frames) && (h.render === 'active' || h.render === 'idle')) {
      const frames = h.frames as number, active = h.render === 'active';
      if (frames > this.frames || (active && !this.active)) this.progressAt = now;
      this.frames = Math.max(this.frames, frames);
      this.active = active;
    }
    if (!this.stale) return null;
    this.stale = false;
    return { log: 'resumed' };
  }

  /** Reset heartbeat and render-progress clocks after system sleep so wake latency is not treated as a hang. */
  reset(now: number): void {
    this.helloAt = now;
    if (this.last !== null) this.last = { ...this.last, at: now };
    this.progressAt = now;
    this.stale = false;
  }

  /** `receiving`: the window takes the mouse (the last heartbeat's click_through false and not hidden), or a drag runs. */
  check(now: number, hidden: boolean): WatchdogVerdict {
    // A login launch shares a cold machine with everything else starting: a slow start is not a hang.
    const grace = this.startedAt !== null && now - this.startedAt < WATCHDOG.startupGrace ? WATCHDOG.startupScale : 1;
    if (this.last === null) return now - this.helloAt > WATCHDOG.firstHeartbeat * grace ? { kill: 'first_heartbeat_timeout' } : null;
    const silent = now - this.last.at;
    const receiving = !this.last.clickThrough && !hidden;
    if (silent > (receiving ? WATCHDOG.receiving * grace : WATCHDOG.clickThrough)) return { kill: 'heartbeat_timeout' };
    if (silent > WATCHDOG.stale) {
      if (this.stale) return null;
      this.stale = true;
      return { log: 'stale' };
    }
    // Not scaled: progress is counted from the hello, which comes after the first frame, so a stall is a hang, not a slow start.
    if (this.active && now - this.progressAt > WATCHDOG.renderStall) return { kill: 'render_stall' };
    return null;
  }
}

/** One `hit_capsules` item: the segment `a`–`b` grown by `r`, in window or global points. */
export interface Capsule { ax: number; ay: number; bx: number; by: number; r: number }
export interface Box { x: number; y: number; w: number; h: number }
export type AnyCapsule = Capsule | { a: { x: number; y: number }; b: { x: number; y: number }; r: number };

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The well-formed items of `hit_capsules.capsules`; the others are dropped. */
export function readCapsules(list: unknown): Capsule[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((item: Record<string, unknown> | null) => {
    const a = item?.a, b = item?.b;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 2 || b.length !== 2 || ![...a, ...b, item!.r].every(finite)) return [];
    return [{ ax: a[0] as number, ay: a[1] as number, bx: b[0] as number, by: b[1] as number, r: item!.r as number }];
  });
}

/** True when `p` lies within `r + grow` of a capsule's segment. */
export function capsuleHit(p: { x: number; y: number }, capsules: readonly AnyCapsule[], grow = 0): boolean {
  return capsules.some((c) => {
    const ax = 'ax' in c ? c.ax : c.a.x, ay = 'ay' in c ? c.ay : c.a.y;
    const bx = 'bx' in c ? c.bx : c.b.x, by = 'by' in c ? c.by : c.b.y;
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - ax) * dx + (p.y - ay) * dy) / len2));
    const ex = ax + t * dx - p.x, ey = ay + t * dy - p.y, r = c.r + grow;
    return ex * ex + ey * ey <= r * r;
  });
}

/** CGRect.contains: the min edges are inside, the max edges are not. */
export const boxContains = (b: Box, p: { x: number; y: number }): boolean => p.x >= b.x && p.x < b.x + b.w && p.y >= b.y && p.y < b.y + b.h;

export const boxGrow = (b: Box, d: number): Box => ({ x: b.x - d, y: b.y - d, w: b.w + 2 * d, h: b.h + 2 * d });

export function boxUnion(a: Box, b: Box): Box {
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

/** The overlap of two boxes; null when they only touch or are apart. */
export function boxIntersection(a: Box, b: Box): Box | null {
  const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y), x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

/** The capsules' bounding rectangle; null without any. */
export function capsulesBox(capsules: Capsule[]): Box | null {
  if (capsules.length === 0) return null;
  const x0 = Math.min(...capsules.map((c) => Math.min(c.ax, c.bx) - c.r)), y0 = Math.min(...capsules.map((c) => Math.min(c.ay, c.by) - c.r));
  const x1 = Math.max(...capsules.map((c) => Math.max(c.ax, c.bx) + c.r)), y1 = Math.max(...capsules.map((c) => Math.max(c.ay, c.by) + c.r));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Cursor timing in seconds and distance in screen points. */
export const CURSOR = { sample: 1 / 60, keepalive: 0.1, fresh: 0.5, near: 120, margin: 10, pointerInterval: 0.1, pointerSpeedStep: 50 } as const;

const within = (p: { x: number; y: number }, box: Box | null, distance: number) =>
  box !== null && Math.hypot(Math.max(box.x - p.x, 0, p.x - box.x - box.w), Math.max(box.y - p.y, 0, p.y - box.y - box.h)) <= distance;

export interface PointerState { speed: number; hoverMs: number; near: boolean; shake: boolean }

/** Speed, shake, hover and near from the cursor samples, for `pointer`. */
export class CursorKinematics {
  static readonly speedWindow = 0.1;
  static readonly shakeWindow = 0.6;
  static readonly shakeReversals = 4;
  static readonly nearDistance = 120;
  /** Leaving near takes this much, so a cursor resting near 120 pt does not flip it. */
  static readonly nearExitDistance = 160;
  /** Near is judged against the union of this long's bounds, so a retracted arm does not shrink them at once. */
  static readonly nearBoundsWindow = 1;
  private samples: { ts: number; x: number; y: number }[] = [];
  private hoverSince: number | null = null;
  private near = false;
  private recentBounds: { ts: number; box: Box }[] = [];

  sample(ts: number, p: { x: number; y: number }, box: Box | null, hit: boolean): void {
    this.samples = this.samples.filter((s) => ts - s.ts <= CursorKinematics.shakeWindow);
    this.samples.push({ ts, x: p.x, y: p.y });
    this.hoverSince = hit ? this.hoverSince ?? ts : null;
    this.recentBounds = box === null ? [] : [...this.recentBounds.filter((b) => ts - b.ts <= CursorKinematics.nearBoundsWindow), { ts, box }];
    const all = this.recentBounds.reduce<Box | null>((u, b) => (u === null ? b.box : boxUnion(u, b.box)), null);
    this.near = within(p, all, this.near ? CursorKinematics.nearExitDistance : CursorKinematics.nearDistance);
  }

  state(now: number): PointerState {
    const fast = this.samples.filter((s) => now - s.ts <= CursorKinematics.speedWindow);
    let speed = 0;
    const first = fast[0], last = fast.at(-1);
    if (first && last && last.ts > first.ts) {
      let path = 0;
      for (let i = 1; i < fast.length; i++) path += Math.hypot(fast[i]!.x - fast[i - 1]!.x, fast[i]!.y - fast[i - 1]!.y);
      speed = path / (last.ts - first.ts);
    }
    const recent = this.samples.filter((s) => now - s.ts <= CursorKinematics.shakeWindow);
    const directions = recent.slice(1).map((s, i) => s.x - recent[i]!.x).filter((d) => d !== 0);
    const reversals = directions.slice(1).filter((d, i) => (d > 0) !== (directions[i]! > 0)).length;
    return { speed, shake: reversals >= CursorKinematics.shakeReversals,
      hoverMs: this.hoverSince === null ? 0 : Math.round((now - this.hoverSince) * 1000), near: this.near };
  }
}

export const TERMINAL_BEHAVIOR_PHASES = ['rejected', 'completed', 'blocked', 'cancelled', 'expired'];

export type BodyHolder = 'agent' | 'local' | 'user' | 'drag' | 'pose' | 'give_way' | 'seat' | 'window_seat' | 'edge' | 'walk' | 'turn';
export type BodyBlock = 'local_holds' | 'body_locked:pose' | 'body_locked:give_way' | 'user_plays' | 'framing_fixed' | 'framing_locked' | 'dragging';

/** A `body_state` without `v` and `type`: who holds her body and where she can go now. */
export interface BodyState {
  rev: number;
  at_ms: number;
  holder: BodyHolder | null;
  blocks: BodyBlock[];
  places: {
    floor_seat: boolean;
    window_tops: { window_id: number; generation: number; sit: boolean; climb: boolean; why: string | null }[];
    edges: { window_id: number; generation: number; side: 'left' | 'right'; reach: boolean; why: string | null }[];
    walk: { left_pt: number; right_pt: number; free_left: number; free_right: number };
  };
}

/** A `body_action` without `v` and `type`: an action the renderer core started, ended or refused on its own. */
export interface BodyAction {
  at_ms: number;
  kind: 'seat' | 'window_seat' | 'climb' | 'edge_hold' | 'walk' | 'walk_back' | 'give_way' | 'give_way_stand' | 'peek' | 'turn' | 'auto_facing';
  phase: 'started' | 'ended' | 'refused';
  behavior_id: string | null;
  window_id: number | null;
  reason: string | null;
  from_x: number | null;
  to_x: number | null;
}

/** The largest coordinate either side accepts. */
export const MAX_COORDINATE = 100000;
type Fields = Record<string, unknown>;

/** The `behavior_capabilities` of an `actions` list without `error`, behavior ids to null or an unavailable reason;
 *  null when the list has none. */
export function behaviorCapabilities(m: Fields): Record<string, string | null> | null {
  const table = m.behavior_capabilities;
  return m.error === undefined && isObject(table) ? table as Record<string, string | null> : null;
}

/** `speech_cancelled.reason` as agentd's `/speech/cancel` reason. */
export const SPEECH_CANCEL_REASONS: Record<string, string> = { client_cancel: 'client_cancel', playback_failed: 'error' };

export const MOTION_OVERRIDES = { chains: 512, pools: 64, poolEntries: 64, blendIn: 512, keyBytes: 128, weight: 100000, blendSeconds: 2 } as const;

export interface MotionOverridesReceipt {
  req: number;
  character: string;
  applied: { chains: number; pools: number; blend_in: number };
  adjusted: { kind: string; key: string; reason: string }[];
  truncated: boolean;
}

export const REACTION_TRIGGERS = ['pat', 'pinch', 'greet'] as const;
export type ReactionTrigger = typeof REACTION_TRIGGERS[number];
