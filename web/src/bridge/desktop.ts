// Desktop panel types and the `desktop` ops of the bridge, re-exported by protocol.ts.
import type { PluginId } from '../../../protocol/plugins/plugins.generated.mts';
import type { AnchorState, ProcessState, Rect, Unsubscribe } from './protocol';

/** `hud` is the stack cards' page, which native no longer opens as a panel. */
export type DesktopPanel = 'cmd' | 'console' | 'bubble' | 'chip' | 'dock' | 'hud';
export type DockReason = 'hidden' | 'fullscreen' | 'offscreen' | 'stale' | 'noroom';

/** Where the native layout put this panel relative to her; pushed only when it changes. */
export interface DesktopAnchor {
  panel: DesktopPanel;
  state: AnchorState;
  side: 'left' | 'right' | 'above' | 'below' | 'corner' | 'menubar' | 'status' | 'mouse' | 'split';
  docked: DockReason | null;
  /** More than 240pt from her head: the page draws an edge caret toward her. */
  far: boolean;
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
}

export interface PageTypography {
  family: 'sans' | 'serif' | 'mono';
  size: number;
  weight: number;
  ink: string;
  paper: string;
  layout: 'inline' | 'aside' | 'card';
}

export type AnnotationKind = 'box' | 'ring' | 'arrow' | 'label' | 'pointer' | 'line' | 'arc' | 'path' | 'ink' | 'highlight' | 'hand' | 'note' | 'sketch';

/** One of her annotations over another app's window, in page px (top left of the page). */
export interface PageAnnotation {
  id: string;
  kind: AnnotationKind;
  rect: Rect;
  /** arrow and pointer: where the arrow starts and the pointer flies from. */
  from?: { x: number; y: number };
  points?: { x: number; y: number }[];
  fading?: boolean;
  breaks?: number[];
  typography?: PageTypography;
  /** A locally measured text column relative to rect, in CSS px. */
  space?: { x: number; y: number; width: number; height: number; above: number; size: number; lineHeight: number };
  angles?: [number, number];
  /** label always; the other kinds may have one. */
  text?: string;
  /** How long the line takes to draw. */
  drawMs: number;
}

/** How her character draws them; without one they are the plain lines. */
export interface AnnotationStyle {
  stroke: 'ink';
  /** `#RRGGBB`. */
  color: string;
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
  | { kind: 'open'; mode: CmdMode; prefill?: string; at?: { x: number; y: number } }
  /** The console page's own channel (`#/console`) opens with it; the other pages never get it. */
  | { kind: 'openConsole' }
  | { kind: 'close' }
  | { kind: 'focusTop' }
  | { kind: 'expandStack' }
  /** The selection hot key's one read, sent just before the `open` of 快速输入 it belongs to. */
  | { kind: 'selection'; source: 'selection' | 'clipboard'; text: string; app: string | null; truncated: boolean }
  /** The selection hot key read nothing; `message` says why. Sent like `selection`. */
  | { kind: 'selectionRefused'; message: string }
  /** 快速输入 opens with a drop scope of `files` files; what is sent from it carries `scopeId`. Sent like `selection`. */
  | { kind: 'scope'; scopeId: string; files: number }
  /** 快速输入 opens with the window she was dragged onto; what is sent from it carries `lookWindow`. Sent like `selection`. */
  | { kind: 'window'; windowId: number; pid: number; app: string | null; title: string | null }
  /** A short line the bubble shows for a few seconds, such as why a click on her asked nothing. */
  | { kind: 'notice'; text: string }
  /** The status chip's 未读 opened: the bubble shows it again, once. */
  | { kind: 'reopen'; item: UnreadItem }
  /** The held right button that opened the wheel, in the wheel page's CSS px; `ms` since it went down. */
  | { kind: 'ringPointer'; phase: 'move'; x: number; y: number }
  | { kind: 'ringPointer'; phase: 'up'; x: number; y: number; ms: number };

export type DesktopActionName =
  | 'look'
  | 'hide'
  | 'show'
  | 'clickThroughAll'
  /** Her wheel's 暂停观察 1 小时: agentd keeps the pause from the desktop panels. */
  | 'pauseObservation'
  /** Her wheel's 结束免打扰: the pause ends now. */
  | 'resumeObservation'
  | 'gift'
  | 'freeRoam'
  | 'resetPosition'
  /** Her wheel's 拍照: the photo bar under her. */
  | 'photo'
  /** Her wheel's 调整大小: the resize frame on her. */
  | 'resize'
  | 'quit'
  | 'resetBoxes'
  | 'openStack'
  | 'claimRitual'
  | 'quickInput'
  /** 说话 on her hover buttons: `start` as a press of the push-to-talk key, `stop` as its release. */
  | 'talk'
  /** 停止 on her wheel: ends the user's play on her, whichever page or panel started it. */
  | 'stopPlay'
  /** Her wheel's 姿态: holds the pose row `arg`; none is 自动. */
  | 'pose'
  /** 半身 / 全身: flips config.json `framing`. */
  | 'framing'
  /** 调整镜头: camera mode on her. */
  | 'adjustCamera'
  /** No `arg`: a visible wheel starts 协作 on the saved scope; `stop` ends it, `focus` brings its panel forward. Only the
   *  dedicated panel can approve an operation. */
  | 'collaborate'
  /** The status chip's 未读: the newest unread line or thought again in the bubble. */
  | 'openUnread';

export interface CollaborationState {
  on: boolean;
  scope: 'display' | 'desktop' | 'window';
  phase: 'idle' | 'starting' | 'waiting' | 'sharing' | 'listening' | 'transcribing' | 'responding' | 'acting'
    | 'review' | 'manual' | 'practice' | 'paused' | 'stopped' | 'failed' | 'dormant' | 'waking' | 'reconnecting';
  receiving: boolean;
  pending: 0 | 1;
  fps: 30 | 60;
  video: boolean;
  ended: string | null;
  capture_error?: string;
}

export interface DesktopState {
  live?: CollaborationState & { voice: boolean };
  hidden: boolean;
  clickThroughAll: boolean;
  /** Always false in bust. */
  freeRoam: boolean;
  /** config.json `framing`; 自由活动 is for full only. */
  framing?: 'full' | 'bust';
  quietUntil: number | null;
  /** agentd's 开会 switch, on too while quiet lasts. */
  meeting?: boolean;
  /** Epoch ms observation's pause ends, quiet's too; null while observation goes on. */
  pausedUntil?: number | null;
  /** Epoch ms her hide expires; null while she shows or the hide does not expire. */
  hiddenUntil?: number | null;
  /** Her hover buttons: open after a rest on her, on the side native placed them; compact while she is under 200 px tall. */
  dock: DesktopDock;
  showPresence?: boolean;
  showHoverHints?: boolean;
  /** 对话气泡: whether the text of her lines and thoughts shows over her head; she speaks both either way. */
  showBubble?: boolean;
  /** 气泡透明度: the bubble's and the status column's fill opacity, 0.6–1. */
  bubbleOpacity?: number;
  character: { id: string; name: string } | null;
  characters: { id: string; name: string }[];
  screens: { id: string; name: string; current: boolean }[];
  hotkeys: Record<string, string>;
  /** `helper`: the platform helper; null where the shell has none. */
  pips: { agentd: ProcessState; avatar: ProcessState; voice: 'on' | 'off' | 'denied'; helper?: ProcessState | null };
  computerUseActive: boolean;
  /** The plug-ins agentd runs with, in the registry's order. */
  plugins: PluginId[];
  /** The action id the user plays on her now, from any page or panel; null while none plays. */
  playing?: string | null;
  /** Her pose slots in menu order and the held row's id; null while her renderer has none. */
  poses?: DesktopPoses | null;
  /** Both her renderer and this app list C3 `capture` (拍照's shutter). */
  capture?: boolean;
  /** Her voice in the latest utterances, by the utterance_id the `/feed` line carries: `playing` from a clause's started,
   *  `ended` at its ended, `stopped` at interrupted or failed. */
  playback?: Record<string, 'playing' | 'ended' | 'stopped'>;
  /** Her lines and thoughts the bubble put away unseen: how many, and the newest one's text; null with none. */
  unread?: { count: number; text: string } | null;
}

/** A slot's `id` is its pose row's, null when she has none; `reason` says why it cannot be chosen, null when it can. */
export interface DesktopPoses {
  slots: { title: string; id: string | null; reason: string | null }[];
  current: string | null;
}

export interface DesktopDock {
  talking?: boolean;
  open: boolean;
  /** `split`: the panel spans her, a column of buttons at each end. */
  side: 'left' | 'right' | 'above' | 'split';
  compact: boolean;
}

/** The entry a `/say` was typed in (agentd character_agent/turn_context.py `SURFACE_NAMES`). */
export type SaySurface = 'quick_input' | 'bubble_reply' | 'thought_offer';

export interface SayRequest {
  text: string;
  attachWindow: boolean;
  noMemory?: boolean;
  /** A `POST /agent/scopes` scope the turn may read. */
  scopeId?: string;
  surface?: SaySurface;
  /** The selection typed with; agentd puts it in this turn's context only. */
  quote?: { text: string; app: string | null };
  /** The line (bar/line id) or thought (thought id) of hers the text answers. */
  replyTo?: SayReplyTo;
  /** agentd `/say` `look_window`. */
  lookWindow?: { windowId: number; pid: number };
  /** agentd `/say` `read_url`: the page of 读网页, whose site this turn reads without asking. */
  readUrl?: string;
}

/** agentd `/say` `reply_to`. */
export interface SayReplyTo {
  kind: 'line' | 'thought';
  id: string;
}

/** A refusal carries agentd's status and error code; `detail` is a sentence the page already has (a bridge refusal). */
export type SayResult = { ok: true } | { ok: false; reason: 'agentd' | 'kernel' | 'rejected'; status?: number; code?: string; detail?: string };

/** The desktop panels' `window` ops besides the stack's; they reject `unavailable` where the shell has no desktop host. */
export interface DesktopWindowOps {
  /** The content size in CSS px, which the native panel takes as its own. */
  setContentSize(s: { width: number; height: number }): void;
  /** Hands the keyboard back to the app that had it. */
  releaseKey(): void;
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
  /**
   * `arg` is `start` | `stop` for `talk`. `quickInput` opens
   * 快速输入 in the bubble; its optional `arg`, `{"scopeId", "files"}` as JSON, opens it with that drop scope.
   */
  action(name: DesktopActionName, arg?: string): Promise<void>;
  /** One line, at most 200 characters, that her bubble shows for a few seconds as a `notice` command. */
  notice(text: string): void;
  /** Her line or thought the bubble's timer put away before the user looked at it; the status chip counts it. */
  unread(item: UnreadItem): void;
  /** 最近消息: the last 20 announcements, newest first. */
  onRecent(cb: (rows: RecentAnnouncement[]) => void): Unsubscribe;
  /** Marks one read and opens its session in the main window when it has one. */
  openAnnouncement(id: string): Promise<void>;
  markAllRead(): Promise<void>;
}

/** A 最近消息 row; `time` is the local `HH:mm` it came at. */
export interface RecentAnnouncement {
  id: string;
  text: string;
  time: string;
  unread: boolean;
}

/** Her own line (`line_id`) or a thought (thought id), as the bubble showed it. */
export interface UnreadItem {
  kind: 'line' | 'thought';
  id: string;
  text: string;
}
