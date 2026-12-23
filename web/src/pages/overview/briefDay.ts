import { get } from '../../bridge/agentd';
import type { WireBriefError, WireBriefReminder } from '../../domain/wire';

/** 决定简报显示哪些块的开关，各对应设置里的一行；sites：read 开着且允许读网页正文。 */
export type BriefSwitch = 'scr' | 'read' | 'sites' | 'shot' | 'code' | 'agent' | 'voice';

/** 前 7 天（不含这一天）的日均；没有记录为 null。 */
interface Averaged {
  today: number;
  avg7: number | null;
}

/** `enabled` false：它要的开关关着，这一天没有记录。voice 单位秒，cost 单位美元，其余是次数。 */
interface BriefItems {
  done: Averaged & { enabled: boolean; yesterday: number | null };
  err: { today: number };
  /** 0–23 点每小时在电脑前的分钟数，长 24。 */
  fg: { hours: number[] };
  voice: { enabled: boolean; today: number };
  mem: Averaged;
  cost: Averaged;
  mask: { enabled: boolean; today: number };
}

/** `at`：unix 秒。kind：self 她主动且你回了，miss 她主动你没回，reply 她回你。 */
interface BriefLine {
  at: number;
  kind: 'self' | 'reply' | 'miss';
  text: string;
}

/** Her stances in the rollup (Spatial.stance). */
export type Stance = 'sit' | 'sit_window' | 'stand' | 'walk';
export const STANCES: Stance[] = ['sit', 'sit_window', 'stand', 'walk'];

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
  switches: Record<BriefSwitch, boolean>;
  items: BriefItems;
  /** 屏幕感知的读数；enabled 跟 switches.scr，关着时下面都是空的。时间都是 unix 秒。 */
  focus: {
    enabled: boolean;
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
    said: { total: number; self: number };
    /** 最多 3 句：self、reply、miss 各一句，缺哪类就少一句。 */
    lines: BriefLine[];
    touch: { pat: number; pinch: number; drag: number; wheel: number };
    /** 她主动说话的缘由，按次数降序。 */
    why: Array<{ key: string; count: number }>;
    /** 给前台窗口让路的次数。 */
    give_way: number;
    /** 她在桌面上的分钟数；没有来源时为 null。 */
    on_desk_min: number | null;
    clips: BriefClip[];
    /** Minutes in each stance; null while the brief has no rollup. */
    states: Record<Stance, number> | null;
    /** Minutes in each stance by local hour; null with `states`. */
    state_hours: Record<Stance, number[]> | null;
    /** Each time she sat on top of a window, by time. */
    seats: Array<{ start: number; end: number }>;
  };
  /** items.done 计的每一件，按时刻升序；`id` 是任务的，没有任务的编程会话是会话自己的；`files` 是交付的文件名。 */
  done: Array<{ id: string; title: string; at: number; files: string[] }>;
  /** 这一天有对话的话题：第一轮的时刻和这一天的轮数。 */
  talks: Array<{ id: string; title: string; at: number; turns: number }>;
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
  /** Minutes at the computer by hour, length 24. */
  active_min: number[];
  total: { active_min: number; said: number; self: number; replied: number; done: number; err: number };
}

/** GET /brief/range: each day from..to by hour, and the range's rankings. */
export interface BriefRange {
  from: string;
  to: string;
  switches: Record<BriefSwitch, boolean>;
  days: BriefRangeDay[];
  /** Foreground apps from `apps_from` on only: the window records are kept 7 days. */
  apps: Array<{ name: string; minutes: number }>;
  apps_from: string | null;
  states: Record<Stance, number> | null;
  clips: BriefClip[];
}

export const readBriefDay = (date: string) => get<BriefDay>(`/brief/day?date=${date}`);

export const readBriefRange = (from: string, to: string) => get<BriefRange>(`/brief/range?from=${from}&to=${to}`);
