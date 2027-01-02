import { DESKTOP_ACTIONS, FRAMINGS, PRESS_PHASES, type DesktopActionName, type DesktopFraming, type PressPhase } from '../../../../protocol/ui-bridge/desktop.mts';
import { BridgeFailure, type Handler } from './bridge.ts';
import type { ActionPlayed } from './c3.ts';
import type { C2a } from './c3.generated.ts';
import { i18n } from './i18n.ts';
import { oneOf, parseJson, utf8Bytes } from './json.ts';
import type { Heard } from './push-to-talk.ts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';

export type CollaborationAction = 'start' | 'stop' | 'focus';

export interface DesktopActionPorts {
  look(): void;
  setHidden(hidden: boolean): void;
  resetPosition(): void | Promise<void>;
  quit(): void;
  quickInput(scope: { scopeId: string; files: number } | null): void;
  resetBoxes(): void;
  gift?(id: string | null): Promise<void>;
  freeRoam?(): Promise<void>;
  framing?(to: DesktopFraming): Promise<void>;
  adjustCamera?(): boolean;
  openStack(): void;
  openUnread(): void;
  collaborate?(request: CollaborationAction): Promise<void>;
  photo(): void;
  water?(): void;
  talk?(phase: PressPhase, page: unknown): void;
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

/** 免打扰; `quietUntil`: epoch milliseconds, null while it is off or lasts until it is ended. */
export interface ObservationState {
  quiet: boolean;
  quietUntil: number | null;
}

function parseWall(v: unknown): number | null {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v)) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

export function observationState(body: unknown): ObservationState | null {
  const s = asObject(asObject(body)?.observation);
  if (!s) return null;
  return { quiet: s.quiet === true, quietUntil: parseWall(s.quiet_until) };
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
      case 'gift': await given(ports.gift)(id); break;
      case 'freeRoam': await given(ports.freeRoam)(); break;
      case 'framing':
        if (!oneOf(FRAMINGS, id)) throw new BridgeFailure('invalid_args', FRAMINGS.join(' | '));
        await given(ports.framing)(id);
        break;
      case 'adjustCamera':
        if (!given(ports.adjustCamera)()) throw new BridgeFailure('failed', i18n.t('appMain:shared.notLinked'));
        break;
      case 'openStack': ports.openStack(); break;
      case 'openUnread': ports.openUnread(); break;
      case 'photo': ports.photo(); break;
      case 'water': given(ports.water)(); break;
      case 'resetPosition': await ports.resetPosition(); break;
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
        if (!oneOf(PRESS_PHASES, id)) throw new BridgeFailure('invalid_args', PRESS_PHASES.join(' | '));
        given(ports.talk)(id, page);
        break;
      case 'stopPlay': given(ports.stopPlay)(); break;
      case 'pose': await given(ports.pose)(id); break;
    }
    return null;
  };
}

export function mainDesktopAction(collaborate: (op: 'start' | 'stop') => Promise<void>): Handler {
  return async ([name, phase]) => {
    if (name !== 'collaborate') throw new BridgeFailure('not_implemented', `desktop.action ${String(name)}`);
    if (phase !== 'start' && phase !== 'stop') throw new BridgeFailure('invalid_args', 'start | stop');
    await collaborate(phase);
    return null;
  };
}

/** `desktop.dictate`: the `down` that begins a take answers its words, or is declined with why there are none. */
export function dictation<P>(dictate: (phase: PressPhase, page: P) => Promise<Heard>): Handler<P> {
  return async ([phase], page) => {
    if (!oneOf(PRESS_PHASES, phase)) throw new BridgeFailure('invalid_args', PRESS_PHASES.join(' | '));
    const heard = await dictate(phase, page);
    if ('why' in heard) throw new BridgeFailure('declined', heard.why);
    return heard.text;
  };
}

/** Null when nothing needs saying. `status` 0: agentd did not answer. */
export function tapFailure(status: number, body: unknown): string | null {
  const why = status === 409 ? asObject(body)?.while : null;
  if (status === 202 || status === 200 || why === 'speaking') return null;
  return i18n.t(why === 'working' ? 'appCommon:desktopAction.tap.working' : 'appCommon:desktopAction.tap.noResponse');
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
    if (!capabilities.includes('actions') || !send({ v: 1, type: 'stop_action', play_id: this.play.playId })) {
      throw new BridgeFailure('failed', i18n.t('appCommon:desktopAction.cannotStop'));
    }
  }
}
