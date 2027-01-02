// C3 as the Companion speaks it: the framing, the messages, its hello and the heartbeat watchdog.
import errors from '../../../../protocol/errors/errors.json' with { type: 'json' };
import type { A2c, C2a } from './c3.generated.ts';
import { isObject, parseJson, utf8Bytes } from './json.ts';
import { savedOn } from './plugins.ts';
import { current, figureKeys } from './settings.ts';
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';

/** The longest line in bytes, its `\n` included; a longer one closes the connection. */
export const MAX_LINE = 65536;
const PROTOCOL = 3;

/** A line as decodeLine reads it, before its definition is checked: `v` 1 and a `type`; unknown fields are kept and ignored. */
export interface C3Message { v: 1; type: string; [field: string]: unknown }

/** `fallback`: the character it was launched with and did not load, `character` being the one it loaded instead. */
export type AvatarHello = A2c['hello'];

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
  const f = hello.fallback;
  const failure = f && failureOf({ reason: f.code, detail: f.detail });
  return f && failure ? { requested: f.requested, ...failure } : null;
}

export type Heartbeat = A2c['heartbeat'];
export type Stats = A2c['stats'];
export type Actions = A2c['actions'];
export type ActionRow = Actions['actions'][number];
export type ActionPlayed = A2c['action_played'];

/** The message as one line with its `\n`; throws when it would exceed MAX_LINE bytes. */
export function encodeLine(message: { type: string }): string {
  const line = `${JSON.stringify(message)}\n`;
  if (utf8Bytes(line) > MAX_LINE) throw new Error(`C3 line over ${MAX_LINE} bytes: ${message.type}`);
  return line;
}

/** A line (without its `\n`) as a message; null when it is not a JSON object with `v` 1 and a string `type`. */
export function decodeLine(line: string): C3Message | null {
  const value = parseJson(line);
  return isObject(value) && value.v === 1 && typeof value.type === 'string' ? value as C3Message : null;
}

/** `surfaces`: the windows around her are read, and tracked for her. */
export function companionHello(pid: number, build: CompanionBuild, surfaces: boolean): C2a['hello'] {
  return { v: 1, type: 'hello', role: 'companion', pid, protocol: PROTOCOL, capabilities: surfaces ? ['surfaces'] : [], build };
}

export type CompanionBuild = NonNullable<C2a['hello']['build']>;
/** config.json `render_fps` as `fps_tier.user_fps`. */
export type UserFps = NonNullable<C2a['fps_tier']['user_fps']>;

/** `paused` (no frames) while hidden or paused, else `interactive` (60 a second); `user_fps` and `battery_low` cap it. */
export function fpsTier(o: { paused: boolean; userFps: UserFps; batteryLow: boolean }): C2a['fps_tier'] {
  return { v: 1, type: 'fps_tier', tier: o.paused ? 'paused' : 'interactive', user_fps: o.userFps, battery_low: o.batteryLow };
}

/** Touch switches, 「衣装互动」's and the camera's keys in config.json; a missing key keeps its settings.ts default, and any value but a boolean is false. */
export function touchSettings(saved: Record<string, unknown>, platform: ShellPlatform): Omit<C2a['touch_settings'], 'v' | 'type'> {
  const defaults = current({}, null, platform).values;
  const bool = (key: string) => (saved[key] === undefined ? defaults[key] as boolean : saved[key] === true);
  const touch = bool('touch_regions'), keys = figureKeys(saved, platform);
  return { regions: touch, pat: touch, pinch: bool('cheek_pinch'), greet: bool('greet_on_resume'),
    camera_key: keys.figure, rise_key: keys.rise, garment_pull: savedOn('garment_pull', asObject(saved.plugins)) };
}

/** Heartbeat watchdog thresholds in seconds; `silence`, before the first heartbeat too, is `startupScale` times as long for
 *  `startupGrace` after the renderer process started. */
export const WATCHDOG = { silence: 10, renderStall: 4, startupGrace: 60, startupScale: 3 } as const;

/** Heartbeat watchdog for one connection. Use seconds from a single clock. */
export class Watchdog {
  private helloAt: number;
  private readonly startedAt: number | null;
  private last: number | null = null;
  private frames = 0;
  private active = false;
  private progressAt: number;

  /** `startedAt`: when the renderer process started; null without a known start, which has no startup grace. */
  constructor(helloAt: number, startedAt: number | null = null) {
    this.helloAt = helloAt;
    this.startedAt = startedAt;
    this.progressAt = helloAt;
  }

  heartbeat(h: Heartbeat, now: number): void {
    this.last = now;
    const active = h.render === 'active';
    if (h.frames > this.frames || (active && !this.active)) this.progressAt = now;
    this.frames = Math.max(this.frames, h.frames);
    this.active = active;
  }

  /** Reset heartbeat and render-progress clocks after system sleep so wake latency is not treated as a hang. */
  reset(now: number): void {
    this.helloAt = now;
    if (this.last !== null) this.last = now;
    this.progressAt = now;
  }

  /** Why the renderer is to be ended; null while it is well. */
  check(now: number): 'first_heartbeat_timeout' | 'heartbeat_timeout' | 'render_stall' | null {
    // A login launch shares a cold machine with everything else starting: a slow start is not a hang.
    const limit = WATCHDOG.silence * (this.startedAt !== null && now - this.startedAt < WATCHDOG.startupGrace ? WATCHDOG.startupScale : 1);
    if (this.last === null) return now - this.helloAt > limit ? 'first_heartbeat_timeout' : null;
    if (now - this.last > limit) return 'heartbeat_timeout';
    // Not scaled: progress is counted from the hello, which comes after the first frame, so a stall is a hang, not a slow start.
    return this.active && now - this.progressAt > WATCHDOG.renderStall ? 'render_stall' : null;
  }
}

/** One `hit_capsules` item: the segment `a`–`b` grown by `r`, in window or global points. */
export interface Capsule { ax: number; ay: number; bx: number; by: number; r: number }
export interface Box { x: number; y: number; w: number; h: number }

/** `hit_capsules.capsules` as segments. */
export const capsulesOf = (m: A2c['hit_capsules']): Capsule[] =>
  m.capsules.map(({ a, b, r }) => ({ ax: a[0], ay: a[1], bx: b[0], by: b[1], r }));

/** True when `p` lies within `r + grow` of a capsule's segment. */
export function capsuleHit(p: { x: number; y: number }, capsules: readonly Capsule[], grow = 0): boolean {
  return capsules.some(({ ax, ay, bx, by, r: cr }) => {
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - ax) * dx + (p.y - ay) * dy) / len2));
    const ex = ax + t * dx - p.x, ey = ay + t * dy - p.y, r = cr + grow;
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

/** Seconds without a heartbeat, which comes every second, after which her outline counts for nothing. */
export const UNHEARD = 2.5;

/** Points: from her capsules' bounds to where the pointer is near her. */
export const CURSOR = { near: 120, margin: 10 } as const;

export const TERMINAL_BEHAVIOR_PHASES = ['rejected', 'completed', 'blocked', 'cancelled', 'expired'];

/** A message without `v` and `type`, as agentd takes it. */
export type Body<M> = Omit<M, 'v' | 'type'>;
/** Who holds her body and where she can go now. */
export type BodyState = Body<A2c['body_state']>;
/** An action the renderer core started, ended or refused on its own. */
export type BodyAction = Body<A2c['body_action']>;

/** The largest coordinate either side accepts. */
export const MAX_COORDINATE = 100000;

/** The `behavior_capabilities` of an `actions` list without `error`, behavior ids to whether she does them;
 *  null when the list has none. */
export const behaviorCapabilities = (m: Actions): Record<string, boolean> | null =>
  m.error === undefined ? m.behavior_capabilities ?? null : null;

/** `speech_cancelled.reason` as agentd's `/speech/cancel` reason. */
export const SPEECH_CANCEL_REASONS: Record<string, string> = { client_cancel: 'client_cancel', playback_failed: 'error' };

export type ReactionTrigger = 'pat' | 'pinch';
