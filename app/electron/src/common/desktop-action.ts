// `desktop.action`: each name on the shell function her wheel, her hover buttons and the console run; a name whose port the
// shell does not give answers not_implemented. Also the clicks on her that claim a ritual, the gift action's pick and what
// the user plays on her.
import { BridgeFailure, type Handler } from './bridge.ts';
import type { ActionPlayed, ActionRow, C3Message } from './c3.ts';
import { i18n } from './i18n.ts';
import { asObject } from './json.ts';

const DESKTOP_ACTIONS = ['look', 'hide', 'show', 'clickThroughAll', 'pauseObservation', 'resumeObservation', 'gift', 'freeRoam', 'resetPosition',
  'resize', 'photo', 'quit', 'resetBoxes', 'openStack', 'claimRitual', 'quickInput', 'talk', 'stopPlay', 'pose', 'framing', 'adjustCamera', 'openUnread', 'collaborate'] as const;
export type CollaborationAction = 'start' | 'stop' | 'focus';
export type DesktopActionName = (typeof DESKTOP_ACTIONS)[number];

/** The optional ports below answer not_implemented while the shell gives none. */
export interface DesktopActionPorts {
  /** ContextCapturer.look: asks agentd to look at the front window without waiting; nothing without a capturer. */
  look(): void;
  setHidden(hidden: boolean): void;
  /** `PUT /observation/paused` for an hour, a route agentd keeps from the desktop panels. */
  pauseObservation(): Promise<void>;
  /** The same route with 0 minutes: observation goes on now. */
  resumeObservation(): Promise<void>;
  resetPosition(): void;
  quit(): void;
  /** Opens 快速输入 in the bubble, with the drop card's scope when it names one. */
  quickInput(scope: { scopeId: string; files: number } | null): void;
  /** 复位浮窗: every panel drops its user offset and pin. */
  resetBoxes(): void;
  clickThroughAll?(): void;
  /** Plays her gift action; throws why it could not. */
  gift?(): Promise<void>;
  /** Saves 自由活动 flipped; throws when it was not saved. */
  freeRoam?(): Promise<void>;
  /** Saves 半身 / 全身 flipped; throws when it was not saved. */
  framing?(): Promise<void>;
  /** Opens 调整镜头 on her; nothing without her figure. */
  adjustCamera?(): void;
  /** 去处理: the stack to the front. */
  openStack?(): void;
  /** The status chip's 未读: the newest unread line or thought again in the bubble. */
  openUnread?(): void;
  collaborate?(request: CollaborationAction): Promise<void>;
  /** The ritual tag's tap: null when agentd took it, else why not. */
  claimRitual?(): Promise<string | null>;
  /** Opens 调整大小's frame on her; nothing without her frame. */
  resize?(): void;
  /** Opens 拍照's bar under her; nothing without her figure. */
  photo?(): void;
  /** 说话: `start` as a press of the push-to-talk key, `stop` as its release, on the same recording. */
  talk?(phase: 'start' | 'stop'): void;
  /** 停止: ends the user's play on her (DesktopPlay.stop); throws why it could not. */
  stopPlay?(): void;
  /** Holds her in the pose row `id`, null for 自动; throws why she did not take it. */
  pose?(id: string | null): Promise<void>;
}

const MAX_ID_BYTES = 256;

/** The drop card's 问 names its scope as `{"scopeId", "files"}`. */
function scope(arg: string): { scopeId: string; files: number } {
  let v: unknown;
  try {
    v = JSON.parse(arg);
  } catch {
    v = null;
  }
  const o = v as Record<string, unknown> | null;
  if (typeof o !== 'object' || o === null || typeof o.scopeId !== 'string' || o.scopeId === '' || !Number.isInteger(o.files)) {
    throw new BridgeFailure('failed', i18n.t('appCommon:desktopAction.quickInputArgs'));
  }
  return { scopeId: o.scopeId, files: o.files as number };
}

/** The times in epoch milliseconds. */
export interface ObservationState {
  /** null when observation is not paused. */
  pausedUntil: number | null;
  meeting: boolean;
  /** The 屏幕感知 plug-in (`plugins.screen_awareness`) is off: paused with no end. */
  off: boolean;
  /** null when quiet is off; agentd turns meeting and pause on while quiet and ends all three at this time. */
  quietUntil: number | null;
}

/** ISO 8601 with optional fractional seconds. */
export function parseWall(v: unknown): number | null {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v)) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

/** `observation` of a `GET /state` or `/diag/state` body; null when it has none. */
export function observationState(body: unknown): ObservationState | null {
  const o = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).observation : null;
  if (typeof o !== 'object' || o === null || Array.isArray(o)) return null;
  const s = o as Record<string, unknown>;
  return { pausedUntil: parseWall(s.paused_until), meeting: s.meeting === true, off: s.off === true, quietUntil: parseWall(s.quiet_until) };
}

/** Null when quiet is off or its end has passed. */
export function activeQuietUntil(s: ObservationState, now: number): number | null {
  return s.quietUntil !== null && s.quietUntil > now ? s.quietUntil : null;
}

export function desktopAction<P>(ports: DesktopActionPorts): Handler<P> {
  return async ([name, arg]) => {
    const id = arg ?? null;
    if (typeof name !== 'string' || !(DESKTOP_ACTIONS as readonly string[]).includes(name)
      || !(id === null || (typeof id === 'string' && id !== '' && new TextEncoder().encode(id).length <= MAX_ID_BYTES))) {
      throw new BridgeFailure('invalid_args', 'a DesktopActionName and an optional id');
    }
    const action = name as DesktopActionName;
    const required = (): string => {
      if (id === null) throw new BridgeFailure('failed', i18n.t('appCommon:desktopAction.missingArg', { action }));
      return id;
    };
    const given = <F>(port: F | undefined): F => {
      if (port === undefined) throw new BridgeFailure('not_implemented', `desktop.action ${action}`);
      return port;
    };
    switch (action) {
      case 'look': ports.look(); break;
      case 'hide': ports.setHidden(true); break;
      case 'show': ports.setHidden(false); break;
      case 'clickThroughAll': given(ports.clickThroughAll)(); break;
      case 'gift': await given(ports.gift)(); break;
      case 'freeRoam': await given(ports.freeRoam)(); break;
      case 'framing': await given(ports.framing)(); break;
      case 'adjustCamera': given(ports.adjustCamera)(); break;
      case 'openStack': given(ports.openStack)(); break;
      case 'openUnread': given(ports.openUnread)(); break;
      case 'resize': given(ports.resize)(); break;
      case 'photo': given(ports.photo)(); break;
      case 'claimRitual': {
        const failure = await given(ports.claimRitual)();
        if (failure !== null) throw new BridgeFailure('failed', failure);
        break;
      }
      case 'pauseObservation': await ports.pauseObservation(); break;
      case 'resumeObservation': await ports.resumeObservation(); break;
      case 'resetPosition': ports.resetPosition(); break;
      case 'quit': ports.quit(); break;
      case 'resetBoxes': ports.resetBoxes(); break;
      case 'quickInput': ports.quickInput(id === null ? null : scope(id)); break;
      case 'collaborate': {
        // No id starts collaboration on the saved scope.
        const op = id ?? 'start';
        if (op !== 'start' && op !== 'stop' && op !== 'focus') {
          throw new BridgeFailure('invalid_args', 'collaboration action');
        }
        await given(ports.collaborate)(op);
        break;
      }
      case 'talk': {
        const phase = required();
        if (phase !== 'start' && phase !== 'stop') throw new BridgeFailure('invalid_args', i18n.t('appCommon:desktopAction.talkArg'));
        given(ports.talk)(phase);
        break;
      }
      case 'stopPlay': given(ports.stopPlay)(); break;
      case 'pose': await given(ports.pose)(id); break;
    }
    return null;
  };
}

/** The main window's `desktop.action`: 说话, the chat's hold-to-talk mic, on the same port as her hover buttons' 说话; and
 *  设置's 开始协作, whose arg is `{"fps", "video"}` as JSON, on the wheel's start with its notice and grant checks. */
export function mainDesktopAction<P>(talk: DesktopActionPorts['talk'],
  collaborate?: (options: { fps: 30 | 60; video: boolean }) => Promise<void>): Handler<P> {
  return async ([name, phase]) => {
    if (name === 'collaborate') {
      let o: Record<string, unknown> | null = null;
      try { o = asObject(JSON.parse(String(phase))); } catch { /* not JSON */ }
      if (!o || (o.fps !== 30 && o.fps !== 60) || typeof o.video !== 'boolean') {
        throw new BridgeFailure('invalid_args', '{"fps": 30 | 60, "video": boolean}');
      }
      if (!collaborate) throw new BridgeFailure('not_implemented', 'desktop.action collaborate');
      await collaborate({ fps: o.fps, video: o.video });
      return null;
    }
    if (name !== 'talk') throw new BridgeFailure('not_implemented', `desktop.action ${String(name)}`);
    if (phase !== 'start' && phase !== 'stop') throw new BridgeFailure('invalid_args', i18n.t('appCommon:desktopAction.talkArg'));
    if (!talk) throw new BridgeFailure('not_implemented', 'desktop.action talk');
    talk(phase);
    return null;
  };
}

/** Seconds on a monotonic clock. Clicks each within `runEnd` of the last are one run, asked for once `runEnd` passes with
 *  no click; `runEnd` is longer than the plugin's double-click window (0.35 s), so a double click's first half never asks.
 *  agentd takes a `count` up to `maxCount`. */
export const RITUAL = { runEnd: 0.8, maxCount: 20 } as const;

/** What an ended run does: `ask` reports the run of `count` clicks to agentd, which decides what she says; `quiet` is a
 *  run that ends while a request is out. */
export type Settled = { kind: 'ask'; count: number } | { kind: 'quiet' };

/** Groups single clicks on her into runs, each one tap fact for agentd (`POST /interaction/tap`). */
export class RitualTap {
  private lastClick: number | null = null;
  /** Single clicks of the running run. */
  private clicks = 0;
  /** A request is out until `answered`. */
  private asking = false;

  /** A left single click (`click` left/1). */
  click(now: number): void {
    this.lastClick = now;
    this.clicks += 1;
  }

  /** A left double click (`click` left/2): the click before it asks nothing and is not counted. */
  doubleClick(): void {
    this.clicks = Math.max(this.clicks - 1, 0);
  }

  /** Once per run that ended by `now`; null before that and for a run a double click took back. */
  settled(now: number): Settled | null {
    if (this.clicks === 0 || this.lastClick === null || now < this.lastClick + RITUAL.runEnd) return null;
    const count = Math.min(this.clicks, RITUAL.maxCount);
    this.clicks = 0;
    if (this.asking) return { kind: 'quiet' };
    this.asking = true;
    return { kind: 'ask', count };
  }

  /** The request of the last `ask` was answered or failed. */
  answered(): void {
    this.asking = false;
  }
}

/** Config.json `avatar_click` `quick_input` opens 快速输入 besides the ritual tap. */
export const opensQuickInput = (value: unknown): boolean => value === 'quick_input';

/** An ISO 8601 time with the current time zone's offset: `2026-11-20T09:05:00+08:00`. `offset` is Date.getTimezoneOffset's. */
export function localIso(ms: number, offset: number): string {
  const d = new Date(ms - offset * 60_000), p = (n: number) => String(n).padStart(2, '0');
  const zone = offset === 0 ? 'Z' : `${offset > 0 ? '-' : '+'}${p(Math.floor(Math.abs(offset) / 60))}:${p(Math.abs(offset) % 60)}`;
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}${zone}`;
}

/** The answer to `POST /interaction/tap`: null when nothing needs saying. `count` is null
 *  for the ritual tag's tap; `status` 0 when agentd did not answer. */
export function ritualFailure(status: number, body: unknown, count: number | null): string | null {
  if (status === 202) return null;
  const o = asObject(body) ?? {};
  if (status === 409 && o.while === 'working') return i18n.t('appCommon:desktopAction.ritual.working');
  // A direct character click already cut the voice off.
  if (status === 409 && o.while === 'speaking') return count === null ? i18n.t('appCommon:desktopAction.ritual.speaking') : null;
  if (status === 409 && o.error === 'switching') return i18n.t('appCommon:desktopAction.ritual.switching');
  if (status === 200) return count === null ? i18n.t('appCommon:desktopAction.ritual.nothingToPlay') : null;
  return i18n.t('appCommon:desktopAction.ritual.noResponse');
}

/** In order of preference. */
export const GIFT_IDS = ['receive_gift', 'library_interact_receive_gift', 'interact_receive_gift'];

/** The first of `GIFT_IDS` her list has. */
export function giftAction(actions: ActionRow[]): ActionRow | null {
  for (const id of GIFT_IDS) {
    const a = actions.find((x) => x.id === id);
    if (a) return a;
  }
  return null;
}

/** The user's play on her, whichever page or panel sent it: from its `started` until a final `action_played` of
 *  the same `play_id`, or until the link is lost. */
export class DesktopPlay {
  private play: { playId: string; id: string } | null = null;

  /** The playing action's id; null while none plays. */
  get id(): string | null {
    return this.play?.id ?? null;
  }

  /** One `action_played` she sent; true when what plays changed. */
  played(m: ActionPlayed): boolean {
    if (m.phase === 'started') {
      this.play = { playId: m.play_id, id: m.id };
      return true;
    }
    if (this.play?.playId !== m.play_id) return false;
    this.play = null;
    return true;
  }

  /** The link went down; true when something was playing. */
  lost(): boolean {
    const was = this.play !== null;
    this.play = null;
    return was;
  }

  /** `stop_action` for the play through `send`; nothing while none plays. Throws when her renderer, by its listed
   *  `capabilities`, cannot stop it or the link did not take it. */
  stop(send: (m: C3Message) => boolean, capabilities: readonly string[]): void {
    if (this.play === null) return;
    if (!capabilities.includes('action_loop') || !send({ v: 1, type: 'stop_action', play_id: this.play.playId })) {
      throw new Error(i18n.t('appCommon:desktopAction.cannotStop'));
    }
  }
}
