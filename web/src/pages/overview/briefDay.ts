// 每日简报的统计：GET /brief/day 读一天，GET /brief/range 读 7 天或 30 天；做完了、提醒、对话等清单仍读各自原有的接口。
import { get } from '../../bridge/agentd';
import type { WireBriefError, WireBriefReminder } from '../../domain/wire';

/** 决定简报显示哪些块的开关，各对应设置里的一行；sites：read 开着且允许读网页正文。 */
export type BriefSwitch = 'scr' | 'read' | 'sites' | 'shot' | 'code' | 'agent' | 'voice';

export type BriefItemId = 'done' | 'err' | 'turn' | 'line' | 'fg' | 'say' | 'motion' | 'touch' | 'voice' | 'mem' | 'cost' | 'code' | 'shot' | 'mask' | 'rem';

export const ITEM_ORDER: BriefItemId[] = ['done', 'err', 'turn', 'line', 'fg', 'say', 'motion', 'touch', 'voice', 'mem', 'cost', 'code', 'shot', 'mask', 'rem'];

/** brief_day.py NEED: an item counts while any of its switches is on; none means always. */
export const ITEM_NEED: Record<BriefItemId, BriefSwitch[]> = {
  done: ['agent', 'code'],
  err: [],
  turn: [],
  line: [],
  fg: ['scr'],
  say: [],
  motion: [],
  touch: [],
  voice: ['voice'],
  mem: [],
  cost: [],
  code: ['code'],
  shot: ['shot'],
  mask: ['scr', 'shot'],
  rem: [],
};

export interface BriefItem {
  /** false：它要的开关关着，这一天没有记录。 */
  enabled: boolean;
  /** 当天总数；fg 单位分钟，voice 单位秒，cost 单位美元，其余是次数。 */
  today: number;
  /** 0–23 点每小时的数，长 24；今天还没到的小时是 0；只按天记的项为 null。 */
  hours: number[] | null;
  /** 前 7 天（不含这一天）的日均；没有记录为 null。 */
  avg7: number | null;
  yesterday: number | null;
}

/** `at`：unix 秒。kind：self 她主动且你回了，miss 她主动你没回，reply 她回你。 */
export interface BriefLine {
  at: number;
  kind: 'self' | 'reply' | 'miss';
  text: string;
}

export interface BriefCount {
  key: string;
  label: string;
  count: number;
}

/** Her stances in the rollup (Spatial.stance). */
export type Stance = 'sit' | 'sit_window' | 'stand' | 'walk';
export const STANCES: Stance[] = ['sit', 'sit_window', 'stand', 'walk'];

/** A clip she played: `seconds` is its play time summed. */
export interface BriefClip {
  key: string;
  label: string;
  plays: number;
  seconds: number;
}

/** Foreground minutes of one app category (character/behavior.py `category`), in all and by local hour. */
export interface BriefCategory {
  key: string;
  minutes: number;
  hours: number[];
}

export interface BriefDay {
  /** 本地日期 YYYY-MM-DD。 */
  date: string;
  /** 这一天还没过完。 */
  partial: boolean;
  switches: Record<BriefSwitch, boolean>;
  items: Record<BriefItemId, BriefItem>;
  /** 屏幕感知的读数；enabled 跟 switches.scr，关着时下面都是空的。时间都是 unix 秒。 */
  focus: {
    enabled: boolean;
    away_min: number;
    longest: { start: number; minutes: number } | null;
    pauses: Array<[number, number]>;
    /** 前台分钟数按应用，降序，最多 6 个。 */
    apps: Array<{ name: string; minutes: number }>;
    /** 浏览器前台分钟数按域名，降序，最多 6 个；无痕窗口不记；switches.read 关着时为空。 */
    sites: Array<{ host: string; minutes: number }>;
    /** The day's foreground minutes by app category, largest first. */
    categories: BriefCategory[];
    /** Observation paused by the user or held by a meeting, by time. */
    quiet: Array<{ kind: 'pause' | 'meeting'; start: number; end: number }>;
    /** Away from the computer for 30 minutes or more, [start, end], by time. */
    away: Array<[number, number]>;
  };
  her: {
    said: { total: number; self: number; replied: number };
    /** 最多 3 句：self、reply、miss 各一句，缺哪类就少一句。 */
    lines: BriefLine[];
    touch: { pat: number; pinch: number; drag: number; wheel: number };
    /** 她主动开口的原因，按次数降序。 */
    why: BriefCount[];
    /** 播放次数最多的 6 个动作。 */
    motions: BriefCount[];
    /** 桌面行为：坐窗顶、屏幕边缘陪你按分钟，让路、迎接按次数。 */
    desk: Array<BriefCount & { minutes: number | null }>;
    /** enabled 跟 switches.agent。 */
    tools: { enabled: boolean; by_name: BriefCount[]; files_changed: number; run_minutes: number; asked: number };
    /** [unix 秒, 精力, 心情]，取值同 /character/state/history，按时间升序。 */
    mood: Array<[number, number, number]>;
    /** 她在桌面上的分钟数；没有来源时为 null。 */
    on_desk_min: number | null;
    /** Where each behaviour sent her that day (a renewal not counted), most first. */
    places: Array<{ type: string; target: string | null; variant: string | null; count: number }>;
    /** The clips she played longest, at most 10. */
    clips: BriefClip[];
    /** Minutes in each stance; null while the brief has no rollup. */
    states: Record<Stance, number> | null;
    /** Minutes in each stance by local hour; null with `states`. */
    state_hours: Record<Stance, number[]> | null;
    /** Each time she sat on top of a window, by time. */
    seats: Array<{ start: number; end: number }>;
  };
  /** items.err 计的每一条，按时刻升序。 */
  errors: WireBriefError[];
  /** What was masked before sending, by kind, most first. */
  masked: Array<{ key: string; count: number }>;
  reminders: WireBriefReminder[];
  /** Memories first written that day, by time; `pending` waits for the user to confirm it. */
  memories: Array<{ at: number; text: string; pending: boolean }>;
}

export interface BriefRangeDay {
  date: string;
  /** False when agentd kept no record of the day: the app did not run, or the day is past history_retention. */
  recorded: boolean;
  /** By hour, length 24: minutes at the computer, lines with her, tasks done. */
  active_min: number[];
  said: number[];
  tasks: number[];
  total: { active_min: number; said: number; self: number; replied: number; done: number; err: number };
}

/** GET /brief/range: each day from..to by hour, and the range's rankings. */
export interface BriefRange {
  from: string;
  to: string;
  partial: boolean;
  switches: Record<BriefSwitch, boolean>;
  days: BriefRangeDay[];
  categories: BriefCategory[];
  /** Foreground apps from `apps_from` on only: the window records are kept 7 days. */
  apps: Array<{ name: string; minutes: number }>;
  apps_from: string | null;
  states: Record<Stance, number> | null;
  clips: BriefClip[];
}

/** Minutes rounded to whole minutes, as hours and the minutes left over. */
export function hoursMinutes(min: number): { h: number; m: number } {
  const total = Math.round(min);
  return { h: Math.floor(total / 60), m: total % 60 };
}

export const readBriefDay = (date: string) => get<BriefDay>(`/brief/day?date=${date}`);

export const readBriefRange = (from: string, to: string) => get<BriefRange>(`/brief/range?from=${from}&to=${to}`);
