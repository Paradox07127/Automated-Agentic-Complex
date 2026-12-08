// 每日简报的统计：GET /brief/day 一次读回一天；做完了、在做、提醒、观察日报等列表仍读各自原有的接口。
import { get } from '../../bridge/agentd';
import type { WireBriefError } from '../../domain/wire';
import { labelTable } from '../../features/labelTable';
import i18next from '../../i18n';

/** 决定简报显示哪些块的开关，各对应设置里的一行。 */
export type BriefSwitch = 'scr' | 'read' | 'shot' | 'code' | 'agent' | 'voice';

export type BriefItemId = 'done' | 'err' | 'turn' | 'line' | 'fg' | 'say' | 'motion' | 'touch' | 'voice' | 'mem' | 'cost' | 'code' | 'shot' | 'mask' | 'rem';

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

/** Minutes as whole hours and the rest rounded to one decimal; a rest that rounds to 60 carries into the hours. */
export function hoursMinutes(min: number): { h: number; m: number } {
  const tenths = Math.round(min * 10);
  return { h: Math.floor(tenths / 600), m: (tenths % 600) / 10 };
}

export interface BriefDay {
  /** 本地日期 YYYY-MM-DD。 */
  date: string;
  /** 这一天还没过完。 */
  partial: boolean;
  switches: Record<BriefSwitch, boolean>;
  items: Record<BriefItemId, BriefItem>;
  /** 时间页读数；enabled 跟 switches.scr。时间都是 unix 秒。 */
  focus: {
    enabled: boolean;
    away_min: number;
    longest: { start: number; minutes: number } | null;
    pauses: Array<[number, number]>;
    /** 前台分钟数按应用，降序，最多 6 个。 */
    apps: Array<{ name: string; minutes: number }>;
    /** 浏览器前台分钟数按域名，降序，最多 6 个；无痕窗口不记；switches.read 关着时为空。 */
    sites: Array<{ host: string; minutes: number }>;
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
  };
  /** items.err 计的每一条，按时刻升序。 */
  errors: WireBriefError[];
}

export interface ItemMeta {
  name: string;
  /** 名字下的一行说明。 */
  src: string;
  kind?: 'min' | 'sec' | 'usd';
  /** 要其中任一个开关开着；空数组表示不需要开关。 */
  need: BriefSwitch[];
}

export const ITEM_ORDER: BriefItemId[] = ['done', 'err', 'turn', 'line', 'fg', 'say', 'motion', 'touch', 'voice', 'mem', 'cost', 'code', 'shot', 'mask', 'rem'];

const META: Record<BriefItemId, Pick<ItemMeta, 'kind' | 'need'>> = {
  done: { need: ['agent', 'code'] },
  err: { need: ['agent', 'code'] },
  turn: { need: [] },
  line: { need: [] },
  fg: { kind: 'min', need: ['scr'] },
  say: { need: [] },
  motion: { need: [] },
  touch: { need: [] },
  voice: { kind: 'sec', need: ['voice'] },
  mem: { need: [] },
  cost: { kind: 'usd', need: [] },
  code: { need: ['code'] },
  shot: { need: ['shot'] },
  mask: { need: ['scr', 'shot'] },
  rem: { need: [] },
};

export const ITEMS: Record<BriefItemId, ItemMeta> = labelTable(ITEM_ORDER, (id) => ({
  ...META[id],
  name: i18next.t(`overview:items.${id}.name`),
  src: i18next.t(`overview:items.${id}.src`),
}));

const COUNTED = ['turn', 'line', 'say', 'motion', 'touch', 'mem', 'code', 'shot', 'mask', 'rem'] as const;
const counted = (id: BriefItemId): id is (typeof COUNTED)[number] => (COUNTED as readonly string[]).includes(id);

/** The unit after an item's count; '' for an item read as time or money. */
export const unitOf = (id: BriefItemId, n: number): string => (counted(id) ? i18next.t(`overview:items.unit.${id}`, { count: n }) : '');

export const SWITCH_LABEL: Record<BriefSwitch, string> = labelTable(['scr', 'read', 'shot', 'code', 'agent', 'voice'] as const, (id) =>
  id === 'scr' ? i18next.t('plugins:screen_awareness') : id === 'agent' ? i18next.t('plugins:personal_agent') : i18next.t(`overview:switch.${id}`),
);

export const DEFAULT_PINS: BriefItemId[] = ['done', 'err', 'turn', 'fg', 'say', 'cost'];
/** 星标的项关着时，读数带按这个顺序补够 6 个；这些项都不要开关。 */
export const FILL: BriefItemId[] = ['turn', 'line', 'motion', 'touch', 'mem', 'say', 'rem', 'cost'];

/** 总览读数带的 6 项：星标里开着的，再按 FILL 补齐。 */
export function readouts(day: BriefDay, pins: BriefItemId[]): BriefItemId[] {
  const out = pins.filter((id) => day.items[id].enabled);
  for (const id of FILL) {
    if (out.length >= 6) break;
    if (!out.includes(id) && day.items[id].enabled) out.push(id);
  }
  return out.slice(0, 6);
}

export const readBriefDay = (date: string) => get<BriefDay>(`/brief/day?date=${date}`);
