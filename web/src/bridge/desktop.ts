// Desktop panel types and the `desktop` ops of the bridge, re-exported by protocol.ts.
import type { PluginId } from '../../../protocol/plugins/plugins.generated.mts';
import type { AnnotationStyle, PageAnnotation } from '../../../protocol/ui-bridge/annotations.mts';
import type { CollaborationState, DesktopActionName, DesktopFraming, DockReason, PanelSide, PressPhase, UnreadItem, WatchState } from '../../../protocol/ui-bridge/desktop.mts';
import type { SayRequestRequest } from './agentd-routes.generated';
import type { RuntimeSnapshot } from './runtimeSnapshot';
import type { AnchorState, Rect, Unsubscribe } from './protocol';

export type { DockReason, UnreadItem };

export type DesktopPanel = 'cmd' | 'console' | 'bubble' | 'chip' | 'dock' | 'mood';

/** Where the native layout put this panel relative to her; pushed only when it changes. */
export interface DesktopAnchor {
  panel: DesktopPanel;
  state: AnchorState;
  side: PanelSide;
  docked: DockReason | null;
  toHead: { dx: number; dy: number } | null;
  room: { width: number; height: number };
}

/** A drag region moves the panel natively; double-clicking it clears the panel's user offset. */
export interface Region extends Rect {
  drag?: boolean;
}

/** A `[data-glass]` card the native panel lays glass under (corner radius 12, at most 4); same space as `Region`. */
export interface GlassRect {
  x: number;
  y: number;
  w: number;
  h: number;
  /** The value of its `data-glass`: the mark whose text it is. */
  id?: string;
}

/** The desktop blurred under the page: a box in the space of `Region`, its opacity, and all that shows of it now. */
export interface Blur extends Rect {
  alpha: number;
  clip: Rect & { radius: number };
}

export interface AnnotateOverlayState {
  annotations: PageAnnotation[];
  style?: AnnotationStyle;
}

/** `annotate.*`: the annotation overlay page's state and input; only that page is served. */
export interface AnnotateOps {
  /** The annotations now, again on every change. */
  onState(cb: (s: AnnotateOverlayState) => void): Unsubscribe;
  /** The user closed this annotation. */
  dismiss(id: string): Promise<void>;
}

export type CmdMode = 'ring' | 'input';

export type DesktopCommand =
  /** `at`: the wheel's centre in its page, CSS px from the top-left, where she was right-clicked; the hot key's open has none. */
  | { kind: 'open'; mode: 'ring'; id: number; at?: { x: number; y: number } }
  | { kind: 'open'; mode: 'input'; inputId: string }
  | { kind: 'closeInput'; inputId: string }
  /** The user clicked elsewhere (`outside`, which closes only an empty box) or pressed 快速输入's shortcut again; the page closes it. */
  | { kind: 'leaveInput'; inputId: string; from: 'outside' | 'hotkey' }
  /** The console page's own channel (`#/console`) opens with it; the other pages never get it. */
  | { kind: 'openConsole'; id: number }
  | { kind: 'close' }
  | { kind: 'expandStack' }
  /** The selection hot key's one read, sent just before the `open` of 快速输入 it belongs to. */
  | { kind: 'selection'; source: 'selection' | 'clipboard'; text: string; app: string | null; truncated: boolean }
  /** The selection hot key read nothing; `message` says why. Sent like `selection`. */
  | { kind: 'selectionRefused'; message: string }
  /** 快速输入 opens with a drop scope of `files` files; what is sent from it carries `scope_id`. Sent like `selection`. */
  | { kind: 'scope'; scopeId: string; files: number }
  /** 快速输入 opens with the window she was dragged onto; what is sent from it carries `look_window`. Sent like `selection`. */
  | { kind: 'window'; windowId: number; pid: number; app: string | null; bundleId: string | null; title: string | null }
  /** A short line the bubble shows for a few seconds, such as why a click on her asked nothing. */
  | { kind: 'notice'; text: string }
  /** The status chip's 未读 opened: the bubble shows it again, once. */
  | { kind: 'reopen'; item: UnreadItem }
  /** The held right button that opened the wheel, in the wheel page's CSS px; `ms` since it went down. */
  | { kind: 'ringPointer'; phase: 'move'; x: number; y: number }
  | { kind: 'ringPointer'; phase: 'up'; x: number; y: number; ms: number };

export interface DesktopState {
  live?: CollaborationState;
  /** 一起看. */
  watch?: WatchState;
  hidden: boolean;
  gpuLoad: RuntimeSnapshot['avatar']['gpu_load'];
  /** Her voice's state. */
  tts: RuntimeSnapshot['tts']['state'];
  character: { id: string; name: string } | null;
  /** Always false in bust. */
  freeRoam: boolean;
  /** 自由活动 is for full only. */
  framing?: DesktopFraming;
  /** How many things are stuck until the user answers: the column's mark, the menu bar and its popover show this one. */
  waiting?: number;
  /** 免打扰, by hand or by 免打扰时段: she neither speaks up nor looks at the screen. */
  quiet: boolean;
  /** Epoch ms it ends; null while it is off or lasts until it is ended. */
  quietUntil: number | null;
  /** Her hover buttons: open after a rest on her, on the side native placed them; compact while she is under 200 px tall. */
  dock: DesktopDock;
  /** 状态图标: `auto` shows her face only with the pointer on her, as both do what goes on. */
  showPresence?: 'always' | 'auto' | 'off';
  showHoverHints?: boolean;
  /** 开发者模式. */
  devMode?: boolean;
  /** 对话气泡: whether the text of her lines and thoughts shows over her head; she speaks both either way. */
  showBubble?: boolean;
  /** 气泡透明度: the bubble's and the status column's fill opacity, 0.6–1. */
  bubbleOpacity?: number;
  /** 同人表情: whether fan-made stickers show in the desktop overlay too. */
  fanStickers?: boolean;
  characters: { id: string; name: string }[];
  /** Who was out, by id, newest first. */
  recent?: string[];
  hotkeys: Record<string, string>;
  pips: { voice: 'on' | 'off' | 'denied' };
  /** The plug-ins agentd runs with, in the registry's order. */
  plugins: PluginId[];
  /** The action id the user plays on her now, from any page or panel; null while none plays. */
  playing?: string | null;
  /** Her pose slots in menu order and the held row's id; null while her renderer has none. */
  poses?: DesktopPoses | null;
  /** The shell can blur the desktop under a page (`window.setBlur`). */
  blur?: boolean;
  /** Both her renderer and this app list C3 `capture` (拍照's shutter). */
  capture?: boolean;
  /** The look she wears has garments the mouse can pull. */
  garments?: boolean;
  /** Her voice in the latest utterances, by the utterance_id the `/feed` line carries: `playing` from a clause's started,
   *  `ended` at its ended, `stopped` at interrupted or failed. */
  playback?: Record<string, 'playing' | 'ended' | 'stopped'>;
  /** How many downloads run: updates, components and speech models. */
  downloads?: number;
  /** agentd's `/desktop/inbox` `unread`: her lines and thoughts the bubble put away unseen, how many and the newest one's text. */
  unread?: { count: number; text: string } | null;
  /** The user gave no input for a minute, or the screen is locked or asleep. */
  away?: boolean;
  /** She dances or follows a video: nothing of hers but the dance shows. */
  performing?: boolean;
}

/** A slot's `id` is its pose row's, null when she has none; `reason` says why it cannot be chosen, null when it can. */
interface DesktopPoses {
  slots: { title: string; id: string | null; reason: string | null }[];
  current: string | null;
}

interface DesktopDock {
  talking?: boolean;
  /** The pointer rests on her or on the icons beside her, also while the buttons are off or have no room. */
  over?: boolean;
  open: boolean;
  /** `split`: the panel spans her, a column of buttons at each end. */
  side: 'left' | 'right' | 'above' | 'split';
  compact: boolean;
}

/** The entry a `/say` was typed in (agentd character_agent/turn_context.py `SURFACE_NAMES`). */
export type SaySurface = 'quick_input' | 'bubble_reply' | 'thought_offer';

/** agentd's `POST /say`; `attachWindow` has the shell add the window in front as `look_window`. */
export type SayRequest = SayRequestRequest & { attachWindow?: boolean };

/** agentd `/say` `reply_to`. */
export interface SayReplyTo {
  kind: 'line' | 'thought';
  id: string;
}

/** `line`: the id of her answer; a command has none. A refusal carries agentd's status and error code; `detail` is a sentence the page already has (a bridge refusal).
 *  `quiet`: she danced or followed a video as agentd took the line, so its answer shows in the chat page alone.
 *  `scopeWarning`: agentd dropped the default workspace scope because it is no longer available. */
export type SayResult = { ok: true; line?: string; conversation?: string; quiet?: boolean; scopeWarning?: string } | { ok: false; reason: 'agentd' | 'kernel' | 'rejected'; status?: number; code?: string; detail?: string };

/** The desktop panels' `window` ops besides the stack's; they reject `unavailable` where the shell has no desktop host. */
export interface DesktopWindowOps {
  /** The content size in CSS px, which the native panel takes as its own. */
  setContentSize(s: { width: number; height: number; failed?: boolean }): void;
  /** Blurs the desktop under the page there; null, as at first, blurs nothing. */
  setBlur(b: Blur | null): void;
  /** A reply already unfolded by the bubble names its input. Cards borrow the keyboard without one. */
  takeKey(inputId?: string): void;
  /** Return a borrowed key or close only the named input. */
  releaseKey(inputId?: string): void;
  /** Subscribing also tells the native panel the page is alive. */
  onAnchor(cb: (a: DesktopAnchor) => void): Unsubscribe;
  /** One info line in native's ui.log. */
  logInfo(message: string): void;
}

/** The desktop panels (bubble, chip, dock, cmd, console); the ops reject `unavailable` where the shell has no desktop host. */
export interface DesktopOps {
  onState(cb: (s: DesktopState) => void): Unsubscribe;
  /** agentd's `/desktop/presence` JSON, forwarded as it came. */
  onPresence(cb: (raw: unknown) => void): Unsubscribe;
  onCommand(cb: (c: DesktopCommand) => void): Unsubscribe;
  /** 快速输入: the main process sends it to agentd's `POST /say` for the page. */
  say(r: SayRequest): Promise<SayResult>;
  /** The microphone inside an input box: the `down` that begins a take resolves with the words once it ends, empty when the user
   *  dropped them, and rejects `declined` (detail: why there are none); every other call resolves empty. Nothing is sent. */
  dictate(phase: PressPhase): Promise<string>;
  /**
   * `arg` is a PressPhase for `talk`, which sends what it heard. `quickInput` opens
   * 快速输入 in the bubble; its optional `arg`, `{"scopeId", "files"}` as JSON, opens it with that drop scope.
   */
  action(name: DesktopActionName, arg?: string): Promise<void>;
  /** Files dropped on the page, handed over as a drop on her. Where her engine `opens` no files, only a character, dance or motion is taken:
   *  false when others were left. Rejects when none of them is on this computer. */
  drop(files: File[], opens: boolean): Promise<boolean>;
  /** One line, at most 200 characters, that her bubble shows for a few seconds as a `notice` command. A failure (no `receipt`)
   *  while she is hidden or an app is full screen goes to a system notification instead. */
  notice(text: string, receipt?: boolean): void;
}
