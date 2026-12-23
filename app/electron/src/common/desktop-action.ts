import { DESKTOP_ACTIONS, type DesktopActionName } from '../../../../protocol/ui-bridge/desktop.mts';
import { BridgeFailure, type Handler } from './bridge.ts';
import type { ActionPlayed } from './c3.ts';
import type { C2a } from './c3.generated.ts';
import { i18n } from './i18n.ts';
import { parseJson, utf8Bytes } from './json.ts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';

export type CollaborationAction = 'start' | 'stop' | 'focus';

export interface DesktopActionPorts {
  look(): void;
  setHidden(hidden: boolean): void;
  pauseObservation(): Promise<void>;
  resumeObservation(): Promise<void>;
  resetPosition(): void;
  quit(): void;
  quickInput(scope: { scopeId: string; files: number } | null): void;
  resetBoxes(): void;
  clickThroughAll?(): void;
  gift?(): Promise<void>;
  freeRoam?(): Promise<void>;
  framing?(): Promise<void>;
  adjustCamera?(): void;
  openStack(): void;
  openUnread(): void;
  collaborate?(request: CollaborationAction): Promise<void>;
  /** Null when agentd took it, else why not. */
  claimRitual?(): Promise<string | null>;
  resize(): void;
  photo(): void;
  talk?(phase: 'start' | 'stop', page: unknown): void;
  stopPlay?(): void;
  /** `id` null: 自动. */
  pose?(id: string | null): Promise<void>;
}

const MAX_ID_BYTES = 256;

function scope(arg: string): { scopeId: string; files: number } {
  const o = asObject(parseJson(arg));
  if (!o || typeof o.scopeId !== 'string' || o.scopeId === '' || !Number.isInteger(o.files)) {
    throw new BridgeFailure('failed', i18n.t('appCommon:desktopAction.quickInputArgs'));
  }
  return { scopeId: o.scopeId, files: o.files as number };
}

/** Epoch milliseconds, null when not set; `off`: the 屏幕感知 plug-in is off. */
export interface ObservationState {
  pausedUntil: number | null;
  meeting: boolean;
  off: boolean;
  quietUntil: number | null;
}

export function parseWall(v: unknown): number | null {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v)) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

export function observationState(body: unknown): ObservationState | null {
  const s = asObject(asObject(body)?.observation);
  if (!s) return null;
  return { pausedUntil: parseWall(s.paused_until), meeting: s.meeting === true, off: s.off === true, quietUntil: parseWall(s.quiet_until) };
}

export function desktopAction<P>(ports: DesktopActionPorts): Handler<P> {
  return async ([name, arg], page) => {
    const id = arg ?? null;
    if (typeof name !== 'string' || !(DESKTOP_ACTIONS as readonly string[]).includes(name)
      || !(id === null || (typeof id === 'string' && id !== '' && utf8Bytes(id) <= MAX_ID_BYTES))) {
      throw new BridgeFailure('invalid_args', 'a DesktopActionName and an optional id');
    }
    const action = name as DesktopActionName;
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
      case 'openStack': ports.openStack(); break;
      case 'openUnread': ports.openUnread(); break;
      case 'resize': ports.resize(); break;
      case 'photo': ports.photo(); break;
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
        const op = id ?? 'start';
        if (op !== 'start' && op !== 'stop' && op !== 'focus') throw new BridgeFailure('invalid_args', 'collaboration action');
        await given(ports.collaborate)(op);
        break;
      }
      case 'talk':
        if (id !== 'start' && id !== 'stop') throw new BridgeFailure('invalid_args', i18n.t('appCommon:desktopAction.talkArg'));
        given(ports.talk)(id, page);
        break;
      case 'stopPlay': given(ports.stopPlay)(); break;
      case 'pose': await given(ports.pose)(id); break;
    }
    return null;
  };
}

export function mainDesktopAction<P>(talk: ((phase: 'start' | 'stop', page: P) => Promise<string | null>) | undefined,
  collaborate?: (op: 'start' | 'stop', options?: { fps: 30 | 60; video: boolean }) => Promise<void>): Handler<P> {
  return async ([name, phase], page) => {
    if (name === 'collaborate') {
      if (!collaborate) throw new BridgeFailure('not_implemented', 'desktop.action collaborate');
      if (phase === 'stop') {
        await collaborate('stop');
        return null;
      }
      const o = asObject(parseJson(String(phase)));
      if (!o || (o.fps !== 30 && o.fps !== 60) || typeof o.video !== 'boolean') {
        throw new BridgeFailure('invalid_args', '{"fps": 30 | 60, "video": boolean}');
      }
      await collaborate('start', { fps: o.fps, video: o.video });
      return null;
    }
    if (name !== 'talk') throw new BridgeFailure('not_implemented', `desktop.action ${String(name)}`);
    if (phase !== 'start' && phase !== 'stop') throw new BridgeFailure('invalid_args', i18n.t('appCommon:desktopAction.talkArg'));
    if (!talk) throw new BridgeFailure('not_implemented', 'desktop.action talk');
    const why = await talk(phase, page);
    if (why !== null) throw new BridgeFailure('declined', why);
    return null;
  };
}

/** Null when nothing needs saying. `count` null: the ritual tag's tap; `status` 0: agentd did not answer. */
export function ritualFailure(status: number, body: unknown, count: number | null): string | null {
  if (status === 202) return null;
  const o = asObject(body) ?? {};
  if (status === 409 && o.while === 'working') return i18n.t('appCommon:desktopAction.ritual.working');
  if (status === 409 && o.while === 'speaking') return count === null ? i18n.t('appCommon:desktopAction.ritual.speaking') : null;
  if (status === 409 && o.error === 'switching') return i18n.t('appCommon:desktopAction.ritual.switching');
  if (status === 200) return count === null ? i18n.t('appCommon:desktopAction.ritual.nothingToPlay') : null;
  return i18n.t('appCommon:desktopAction.ritual.noResponse');
}

export class DesktopPlay {
  private play: { playId: string; id: string } | null = null;

  get id(): string | null {
    return this.play?.id ?? null;
  }

  played(m: ActionPlayed): boolean {
    if (m.phase === 'started') {
      this.play = { playId: m.play_id, id: m.id };
      return true;
    }
    if (this.play?.playId !== m.play_id) return false;
    this.play = null;
    return true;
  }

  lost(): boolean {
    const was = this.play !== null;
    this.play = null;
    return was;
  }

  stop(send: (m: C2a['stop_action']) => boolean, capabilities: readonly string[]): void {
    if (this.play === null) return;
    if (!capabilities.includes('action_loop') || !send({ v: 1, type: 'stop_action', play_id: this.play.playId })) {
      throw new Error(i18n.t('appCommon:desktopAction.cannotStop'));
    }
  }
}
