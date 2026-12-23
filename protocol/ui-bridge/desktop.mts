// The desktop panels' contract shared by their pages and the shell's layout: `desktop.action`'s names, the gift action's
// pick, agentd's `/say` limit, and the chip's, console's and wheel's page geometry in CSS px.

export const DESKTOP_ACTIONS = [
  'look', 'hide', 'show',
  /** Her wheel's 暂停观察 1 小时: agentd keeps the pause from the desktop panels. */
  'pauseObservation',
  /** Her wheel's 结束免打扰: the pause ends now. */
  'resumeObservation',
  'gift', 'freeRoam', 'resetPosition',
  /** Her wheel's 调整大小: the resize frame on her. */
  'resize',
  /** Her wheel's 拍照: the photo bar under her. */
  'photo',
  'quit', 'resetBoxes', 'openStack', 'claimRitual', 'quickInput',
  /** 说话 on her hover buttons, `arg` a PressPhase. */
  'talk',
  /** 停止 on her wheel: ends the user's play on her, whichever page or panel started it. */
  'stopPlay',
  /** Her wheel's 姿态: holds the pose row `arg`; none is 自动. */
  'pose',
  /** 半身 / 全身: flips config.json `framing`. */
  'framing',
  /** 调整镜头: camera mode on her. */
  'adjustCamera',
  /** The status chip's 未读: the newest unread line or thought again in the bubble. */
  'openUnread',
  /** No `arg`: a visible wheel starts 协作 on the saved scope; `stop` ends it, `focus` brings its panel forward. Only the
   *  dedicated panel can approve an operation. */
  'collaborate',
] as const;
export type DesktopActionName = typeof DESKTOP_ACTIONS[number];

/** What a microphone button tells the shell, which decides when the take ends: `down` its press, `up` its release, `end` a
 *  press cut off, or its page going on without it. */
export const PRESS_PHASES = ['down', 'up', 'end'] as const;
export type PressPhase = typeof PRESS_PHASES[number];

/** Her gift actions in order of preference. */
export const GIFT_IDS = ['receive_gift', 'library_interact_receive_gift', 'interact_receive_gift'];

/** The first of `GIFT_IDS` her list has. */
export function giftAction<T extends { id: string }>(actions: readonly T[]): T | null {
  for (const id of GIFT_IDS) {
    const a = actions.find((x) => x.id === id);
    if (a) return a;
  }
  return null;
}

/** agentd's limit of what the user says at once (daemon/constants.py `MAX_MESSAGE`), counted in Unicode scalars once its
 *  surrounding whitespace is off (`say_text`). */
export const MAX_MESSAGE = 8000;

/** A chip mark's disc, her face's too. */
const MARK = 34;
const GAP = 8;
/** How far a capsule reaches past the column's far edge: its 88 px, less the 10 under the disc. */
const REACH = 78;
/** The tip's widest line and its gap from what it tells. */
const TIP_W = 240;
const TIP_GAP = 6;
/** The chip's column: her face, up to three primary marks and up to four state marks, top down. */
export const CHIP_COLUMN = { width: MARK, height: 8 * MARK + 7 * GAP };
/** The column at the chip panel's centre, with room for the capsules and the tips on either side, for the top mark's ring above
 *  it, and for a two-line tip by the last mark. */
export const CHIP_PANEL = { width: MARK + 2 * (REACH + TIP_GAP + TIP_W), height: CHIP_COLUMN.height + 12 };

/** The console card's foot above a taskbar at the bottom, where Windows 11 stands its tray flyouts. */
export const CONSOLE_LIFT = 12;

/** The wheel's page is a square of this many CSS px. */
export const WHEEL_BOX = 520;

export type DockReason = 'hidden' | 'fullscreen' | 'offscreen' | 'stale' | 'noroom';
/** Where a panel stands to her; `split`, the dock's only: its frame spans her, a column of buttons at each end. */
export type PanelSide = 'left' | 'right' | 'above' | 'below' | 'corner' | 'menubar' | 'status' | 'mouse' | 'split';

export interface CollaborationState {
  on: boolean;
  scope: 'display' | 'desktop' | 'window';
  phase: 'idle' | 'starting' | 'waiting' | 'sharing' | 'listening' | 'transcribing' | 'responding' | 'acting'
    | 'review' | 'manual' | 'practice' | 'paused' | 'stopped' | 'failed' | 'dormant' | 'waking' | 'reconnecting';
  receiving: boolean;
  pending: 0 | 1;
  ended: string | null;
  capture_error?: string;
}

/** The camera of the framing config.json holds: degrees and a zoom of 1 to 4. */
export interface CameraValue {
  yaw: number;
  pitch: number;
  /** Only in full. */
  zoom?: number;
  /** 半身's camera distance in metres, 0.5 to 3; only in bust. */
  distance?: number;
  /** 半身's vertical field of view in degrees, 20 to 60; only in bust. */
  fov?: number;
  /** 半身: her head's height in her box, 0.4 to 0.75 of it; only in bust. */
  head?: number;
  /** 半身: her box's size over 全身's, 0.5 to 2; only in bust. */
  size?: number;
  /** 半身: her box's bottom above her screen's, 0 to 0.7 of the screen's height; only in bust. */
  rise?: number;
  /** 半身: her box laid out on her whole screen, over the taskbar or Dock, instead of its visible part; only in bust. */
  cover?: boolean;
}

interface PageRect { x: number; y: number; width: number; height: number }

/** Where the renderer draws her, in the page (CSS px, top-left origin). */
export interface CardsSeat {
  /** Her head; her HP stands over it. */
  head: PageRect;
  /** Her cards on the table; her points stand under them. */
  hand: PageRect;
}

/** Her own line (`line_id`) or a thought (thought id), as the bubble showed it. */
export interface UnreadItem {
  kind: 'line' | 'thought';
  id: string;
  text: string;
}
