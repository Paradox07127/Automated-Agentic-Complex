// The desktop panels' contract shared by their pages and the shell's layout: `desktop.action`'s names, the gift action's
// pick, agentd's `/say` limit, and the chip's, console's and wheel's page geometry in CSS px.
import type { UiLanguage } from '../i18n/language.mts';
import type { DanceLyrics } from './motion.mts';
import { asObject, finiteNumber } from './values.mts';

export const DESKTOP_ACTIONS = [
  'look', 'hide', 'show',
  /** 送礼物: the `Gift` whose id is `arg`; without one, a gift and no more. */
  'gift',
  'freeRoam', 'resetPosition',
  /** Her wheel's 拍照: the photo bar under her. */
  'photo',
  /** Her wheel's 射流无人机: opens the aiming page over her screen, or puts it away. */
  'water',
  'quit', 'resetBoxes', 'openStack', 'quickInput',
  /** 说话 on her hover buttons, `arg` a PressPhase. */
  'talk',
  /** 停止 on her wheel: ends the user's play on her, whichever page or panel started it. */
  'stopPlay',
  /** Her wheel's 姿态: holds the pose row `arg`; none is 自动. */
  'pose',
  /** 展示方式: shows her as the FRAMINGS member `arg`. */
  'framing',
  /** 调整全身 / 调整半身: her camera, and her size and height. */
  'adjustCamera',
  /** The status chip's 未读: the newest unread line or thought again in the bubble. */
  'openUnread',
  /** No `arg`: a visible wheel starts 协作 on the saved scope; `stop` ends it, `focus` brings its panel forward. Only the
   *  dedicated panel can approve an operation. */
  'collaborate',
] as const;
export type DesktopActionName = typeof DESKTOP_ACTIONS[number];

/** How she is shown: `window` is the upper body in 立体窗口. */
export const FRAMINGS = ['full', 'bust', 'window'] as const;
export type DesktopFraming = typeof FRAMINGS[number];

/** What a microphone button tells the shell, which decides when the take ends: `down` its press, `up` its release, `end` a
 *  press cut off, or its page going on without it. */
export const PRESS_PHASES = ['down', 'up', 'end'] as const;
export type PressPhase = typeof PRESS_PHASES[number];

/** Her gift actions in order of preference. */
export const GIFT_IDS = ['receive_gift', 'library_interact_receive_gift', 'interact_receive_gift'];

/** One of `GIFTS_FILE`'s `gifts`, in the order they show. */
export interface Gift {
  id: string;
  name: Record<UiLanguage, string>;
  about: Record<UiLanguage, string>;
  /** agentd's character/gifts.py holds these two against her taste. */
  pick: string;
  topics: string[];
  /** Beside `GIFTS_FILE`. */
  icon: string;
}

/** In game-ui/; an app without the game's art has none, and a gift there has no name. */
export const GIFTS_FILE = 'gifts/gifts.json';

/** One of `EMOTES_FILE`'s `emotes`, in the order they show: a picture the user sends her in the chat. */
export interface Emote {
  id: string;
  /** What it means, which her model is sent as the user's words. */
  name: Record<UiLanguage, string>;
  /** What she answers it with at once: one of these sounds of hers, and a face and a gesture. */
  sounds: string[];
  intent: string;
  emotion: string;
  /** Beside `EMOTES_FILE`. */
  icon: string;
}

/** In game-ui/; an app without the game's art has none, and the chat offers none. */
export const EMOTES_FILE = 'emotes/emotes.json';

/** A pose of 拍照: its row's action id and its name. */
export interface PhotoPose { id: string; title: string }

/** `photo.onState`. */
export interface PhotoOverlayState {
  /** Her figure in page points. */
  anchor: { x: number; y: number; width: number; height: number };
  /** Both her renderer and this app list C3 `capture` (the shutter). */
  capture: boolean;
  /** The poses she can take now, in menu order. */
  poses: PhotoPose[];
  /** The pose she holds; null while she moves by herself. */
  pose: string | null;
  /** A `PhotoFilter` id, '' for none. It is on her until the page closes, then the saved one is back. */
  filter: string;
  /** Where the pictures go. */
  folder: string;
}

/** `water.onState`. */
export interface WaterState {
  /** Her figure as the page opened, in page points. */
  her: { x: number; y: number; width: number; height: number };
  /** The water reaches her now. */
  landing: boolean;
}

/** One of `PICTURE_FILE`'s `filters`, in the order they show; `id` is render_photo_filter's value. */
export interface PhotoFilter { id: string; name: Record<UiLanguage, string> }

/** In game-ui/, beside what the renderer reads; an app without the game's art has none. */
export const PICTURE_FILE = 'picture/picture.json';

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
/** The chip's column: her face and five marks: up to three that wait for the user, the collaboration, the microphone and the eye. What goes on now stands in a row out from the top one, in the room the tips have. */
export const CHIP_COLUMN = { width: MARK, height: 6 * MARK + 5 * GAP };
/** The column at the chip panel's centre, with room for the capsules and the tips on either side, for the top mark's ring above
 *  it, and for a two-line tip by the last mark. */
export const CHIP_PANEL = { width: MARK + 2 * (REACH + TIP_GAP + TIP_W), height: CHIP_COLUMN.height + 12 };

/** The mood bubble's page: a frame of the widest face, its foot at the panel's. */
export const MOOD_PANEL = { width: 100, height: 80 };

/** The console card's foot above a taskbar at the bottom, where Windows 11 stands its tray flyouts. */
export const CONSOLE_LIFT = 12;

/** The wheel's page is a square of this many CSS px. */
export const WHEEL_BOX = 400;

export type DockReason = 'hidden' | 'fullscreen' | 'offscreen' | 'stale' | 'noroom';
/** Where a panel stands to her; `split`, the dock's only: its frame spans her, a column of buttons at each end. */
export type PanelSide = 'left' | 'right' | 'above' | 'below' | 'corner' | 'menubar' | 'status' | 'mouse' | 'split';

export interface CollaborationState {
  on: boolean;
  scope: 'display' | 'window';
  phase: 'idle' | 'starting' | 'waiting' | 'sharing' | 'listening' | 'responding' | 'acting'
    | 'review' | 'paused' | 'stopped' | 'failed' | 'dormant' | 'reconnecting';
  receiving: boolean;
  pending: 0 | 1;
  ended: string | null;
  capture_error?: string;
}

/** A window she can look at with the user; `title` is null when the system does not give it. */
export interface WatchWindow { window_id: number; pid: number; app: string; bundle_id: string; title: string | null }

/** What a picked window is called: its title, else its program. */
export const watchedName = (w: WatchWindow): string => w.title || w.app;

/** What she has of the watched window: `words`, its subtitles alone, for a model that takes no pictures; `no_picture`, none could be taken for a while; null while that is not known yet. */
export type WatchSees = 'pictures' | 'words' | 'black' | 'no_model' | 'no_permission' | 'no_picture' | null;

/** agentd's `/watch/state`: the 一起看 that goes on, `paused` while its window does not show, else how the last one ended. */
export interface WatchState { watch: { id: string; window: WatchWindow; paused: boolean; sees: WatchSees } | null; ended: string | null }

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
  conversation_id?: string;
}

/** The conversation whose deletion takes the item away: a withdrawn thought goes as the one of all her thoughts. */
export const unreadTopic = (item: UnreadItem): string | undefined => item.kind === 'thought' ? 'thoughts' : item.conversation_id;

function inboxSnapshot(value: unknown) {
  const o = asObject(value), unread = asObject(o?.unread);
  if (!o || !Array.isArray(o.recent) || !('unread' in o)) return null;
  const recent = o.recent.flatMap((r) => {
    const x = asObject(r), at = finiteNumber(x?.at);
    return x && typeof x.id === 'string' && typeof x.text === 'string' && at !== null && typeof x.unread === 'boolean'
      ? [{ id: x.id, text: x.text, at, session_id: typeof x.session_id === 'string' ? x.session_id : null, unread: x.unread,
        ...(typeof x.letter === 'string' && { letter: x.letter }) }] : [];
  });
  return { recent, unread: unread && typeof unread.count === 'number' && typeof unread.text === 'string' ? { count: unread.count, text: unread.text } : null };
}

export type InboxSnapshot = NonNullable<ReturnType<typeof inboxSnapshot>>;
interface InboxRead { reconnect: boolean; replay?: InboxSnapshot }

/** Events through stream.latest_seq predate the reconnect read. Keep the last replay only if that read fails. */
export function inboxFeed(load: () => Promise<unknown>, take: (value: InboxSnapshot) => void, failed?: (error: unknown) => void) {
  let replayThrough = 0;
  let pending: InboxRead | null = null;
  const cancel = () => { pending = null; };
  const read = async (reconnect = false) => {
    // A gap/reset immediately after stream already has its own fresh read.
    if (!reconnect && pending?.reconnect) return;
    const mine: InboxRead = { reconnect };
    pending = mine;
    let body: unknown, error: unknown;
    try { body = await load(); } catch (e) { error = e; }
    if (pending !== mine) return;
    cancel();
    const snapshot = inboxSnapshot(body);
    if (snapshot) return take(snapshot);
    replayThrough = 0;
    if (mine.replay) take(mine.replay);
    else failed?.(error);
  };
  const receive = ({ event, data }: { event: string; data: string }) => {
    if (event !== 'stream' && event !== 'inbox') return;
    let value;
    try { value = asObject(JSON.parse(data)); } catch { return; }
    if (event === 'stream') {
      replayThrough = finiteNumber(value?.latest_seq) ?? 0;
      void read(true);
      return;
    }
    const snapshot = inboxSnapshot(value);
    if (!snapshot) return;
    if (typeof value?.seq === 'number' && value.seq <= replayThrough) {
      if (pending) pending.replay = snapshot;
    } else {
      cancel();
      take(snapshot);
    }
  };
  return { read, receive, cancel };
}

/** The downloads that are no component's; a component's has its own id. */
export const DOWNLOAD_ID = { app: 'app-update', breeze: 'voice.breeze', base: 'voice.base', speech: 'voice.recognizer' } as const;

/** `visitor.onState`: which small dragon looks in, and from which side of the screen. */
export interface VisitorState {
  who: number;
  side: 'left' | 'right';
}

/** `downloads.onList`: a download the window in the corner of the screen lists. */
export interface DownloadItem {
  id: string;
  of: 'app' | 'component' | 'voice';
  /** `ready`: an update that waits for the app's restart. */
  state: 'downloading' | 'verifying' | 'installing' | 'done' | 'ready' | 'failed';
  /** Null while its size is asked for. */
  fraction: number | null;
  /** What `fraction` is of; null for one whose share is not of bytes. */
  bytes: number | null;
  /** An update's. */
  version: string | null;
  /** Why it failed: the job's reason, or the component index's when that has nothing to download. */
  reason: string | null;
  why: 'job' | 'index' | null;
}

/** `dance.onState`: the dance she plays on the desktop, which of the queue's are beside it, whether its strip may show, the music's level 0–1
 *  and whether the pointer rests over the strip. `lyrics` start `offsetS` seconds before the dance does. `open`: the lists show over the strip, in
 *  the room that `window.setContentSize` asked for. `startsAt`: she does not dance yet, and begins at that epoch millisecond; null once she does. */
export interface DanceBarState { id: string; title: string; previous: boolean; next: boolean; lyrics: (DanceLyrics & { offsetS: number }) | null; bar: boolean; volume: number; near: boolean; open?: boolean; startsAt: number | null }
