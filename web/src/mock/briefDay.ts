// GET /brief/day?date=YYYY-MM-DD and GET /brief/range?from=&to=：今天按假数据钟点截断，别的日子按日期种子缩放同一模板，
// 所以多天读回的每一天和单天读回的同一天对得上；请求或页面地址里的 sw=scr,voice 只开列出的开关（演示用）。
import { appNow } from '../bridge/clock';
import type { WireBriefError } from '../domain/wire';
import { ITEM_NEED, ITEM_ORDER, type BriefClip, type BriefDay, type BriefItemId, type BriefRange, type BriefRangeDay, type BriefSwitch, type Stance } from '../pages/overview/briefDay';
import { hashParam } from './fixtures';
import type { MockRoute } from './types';

const SWITCHES: BriefSwitch[] = ['scr', 'read', 'sites', 'shot', 'code', 'agent', 'voice'];
const z = (n: number) => Array.from({ length: n }, () => 0);
// 一天的模板，下标是钟点；8 点前和 22 点后是 0。
const SHAPE: Record<BriefItemId, number[]> = {
  done: [...z(10), 1, 2, 0, 1, 1, 1, 1, 0, 1, 0, 0, 0, 0, 0],
  err: [...z(10), 1, ...z(13)],
  turn: [...z(8), 1, 4, 3, 2, 1, 5, 4, 3, 2, 1, 0, 2, 3, 1, 0, 0],
  line: [...z(9), 4, 3, 5, 0, 6, 8, 5, 3, 2, 0, 2, 4, 1, 0, 0],
  fg: [...z(8), 12, 48, 55, 52, 20, 35, 58, 54, 50, 41, 18, 0, 22, 35, 10, 0],
  say: [...z(9), 1, 0, 1, 0, 1, 1, 1, 1, 0, 0, 1, 0, 0, 0, 0],
  motion: [...z(8), 3, 6, 5, 7, 2, 6, 8, 9, 6, 5, 2, 0, 3, 4, 1, 0],
  touch: [...z(9), 2, 0, 1, 3, 1, 2, 0, 1, 0, 0, 1, 0, 0, 0, 0],
  voice: [...z(9), 50, 40, 60, 0, 70, 120, 80, 30, 20, 0, 20, 30, 0, 0, 0],
  mem: [...z(9), 1, 1, 0, 0, 1, 1, 1, 0, 0, 0, 1, 0, 0, 0, 0],
  cost: [...z(24)],
  code: [...z(9), 2, 1, 1, 0, 1, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0],
  shot: [...z(8), 2, 6, 7, 5, 0, 4, 8, 5, 4, 3, 1, 0, 2, 3, 0, 0],
  mask: [...z(9), 2, 3, 1, 0, 2, 3, 1, 1, 0, 0, 1, 0, 0, 0, 0],
  rem: [...z(15), 1, ...z(5), 1, 0, 0],
};
// `errors` takes these in turn, one per error `items.err` counts.
const FAILED: Array<Omit<WireBriefError, 'at'>> = [
  { kind: 'turn', id: 'line-mock-err1', title: null, reason: 'timeout', task_id: null, run_id: 'line-mock-err1', turn_id: 'line-mock-err1', trace_id: '5f1c0e7a-2b3d-4c8e-9a10-0d4e6b7c8a91', session_id: null },
  { kind: 'task', id: 'task-mock-err1', title: '整理 11 月发票', reason: 'verify_failed', task_id: 'task-mock-err1', run_id: 'run-mock-err1', turn_id: null, trace_id: null, session_id: null },
  { kind: 'session', id: 'claude:mock-session', title: null, reason: 'error', task_id: null, run_id: null, turn_id: null, trace_id: null, session_id: 'claude:mock-session' },
];
// The day's reminders by hour, the same hours SHAPE.rem counts.
const REMINDERS: Array<[number, string]> = [[15, '交报销单'], [21, '给绿萝浇水']];
const AVG: Record<BriefItemId, number> = { done: 5.1, err: 0.6, turn: 18, line: 27, fg: 340, say: 7, motion: 52, touch: 6, voice: 300, mem: 3.4, cost: 1.12, code: 4.3, shot: 41, mask: 9, rem: 1.6 };

const APPS: Array<[string, number]> = [['Visual Studio Code', 150], ['Terminal', 80], ['Chrome', 70], ['飞书', 40], ['Finder', 20], ['其他', 20]];
const APP_TOTAL = APPS.reduce((a, [, m]) => a + m, 0);
const SITES: Array<[string, number]> = [['github.com', 34], ['docs.python.org', 18], ['developer.apple.com', 12], ['stackoverflow.com', 9]];
// Share of the foreground minutes by app category.
const CATEGORIES: Array<[string, number]> = [['coding', 0.42], ['terminal', 0.16], ['chat', 0.14], ['browsing', 0.12], ['media', 0.09], ['files', 0.07]];
// Minutes in each stance on a full day.
// The stance she mostly takes in each hour she is out, and the minutes left to the others.
const STANCE_AT = (h: number): Stance => (h < 12 ? 'sit' : h < 14 ? 'stand' : h < 15 ? 'sit_window' : h < 18 ? 'sit' : h % 2 ? 'walk' : 'stand');
const STANCE_NAMES: Stance[] = ['sit', 'sit_window', 'stand', 'walk'];
const CLIPS: Array<[string, string, number, number]> = [
  ['A_clip_sit_window_loop', '坐在窗口顶上', 1, 2640],
  ['A_clip_chin_rest', '托腮发呆', 5, 370],
  ['A_clip_stretch', '伸懒腰', 6, 24],
  ['A_clip_watch', '看手表', 4, 13],
  ['A_clip_nod', '点头附和', 9, 14],
  ['A_clip_wave', '开心地挥手', 2, 6],
];

const pad = (n: number) => String(n).padStart(2, '0');
const dayOf = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const seeded = (s: number) => () => ((s = (s * 9301 + 49297) % 233280), s / 233280);

function build(date: string, on: Record<BriefSwitch, boolean>): BriefDay {
  const now = appNow();
  const today = dayOf(now) === date;
  const nowHour = new Date(now).getHours() + new Date(now).getMinutes() / 60;
  const day0 = new Date(`${date}T00:00:00`).getTime() / 1000;
  const end = today ? now / 1000 : day0 + 86400;
  const r = seeded(Number(date.replaceAll('-', '')));
  const k = today ? 1 : 0.6 + r() * 0.7;
  const has = (id: BriefItemId) => ITEM_NEED[id].length === 0 || ITEM_NEED[id].some((s) => on[s]);
  const items = Object.fromEntries(
    ITEM_ORDER.map((id) => {
      const hours = SHAPE[id].map((v, h) => (today && h > nowHour ? 0 : Math.round(v * k * (today ? 1 : 0.7 + r() * 0.6))));
      const enabled = has(id);
      const total = id === 'cost' ? +(1.31 * (today ? 0.64 : k)).toFixed(2) : hours.reduce((a, b) => a + b, 0);
      return [id, { enabled, today: enabled ? total : 0, hours: id === 'cost' || id === 'mask' ? null : enabled ? hours : z(24), avg7: AVG[id], yesterday: +(AVG[id] * 1.1).toFixed(id === 'cost' ? 2 : 0) }];
    }),
  ) as BriefDay['items'];
  const share = today ? Math.min(1, nowHour / 22) : k;
  const quiet = (
    [
      ['meeting', 10.5, 11],
      ['pause', 14.5, 15.5],
      ['meeting', 16.5, 17.33],
    ] as const
  )
    .map(([kind, a, b]) => ({ kind, start: day0 + a * 3600, end: Math.min(end, day0 + b * 3600) }))
    .filter((q) => q.end > q.start);
  const maskTotal = items.mask.today;
  // She is out the hours the user is at the computer: most of the hour in one stance, a little in the next.
  const stanceHours = Object.fromEntries(STANCE_NAMES.map((st) => [st, z(24)])) as Record<Stance, number[]>;
  SHAPE.motion.forEach((v, h) => {
    if (v === 0 || (today && h > nowHour)) return;
    const main = STANCE_AT(h);
    stanceHours[main][h] = 44;
    stanceHours[STANCE_NAMES[(STANCE_NAMES.indexOf(main) + 2) % 4]!][h] = 9;
  });
  return {
    date,
    partial: today,
    switches: on,
    items,
    focus: {
      enabled: on.scr,
      away_min: on.scr ? 65 : 0,
      longest: on.scr ? { start: day0 + 14 * 3600, minutes: 98 } : null,
      pauses: on.scr ? quiet.map((q): [number, number] => [q.start, q.end]) : [],
      apps: on.scr ? APPS.map(([name, m]) => ({ name, minutes: Math.round((m * items.fg.today) / APP_TOTAL) })) : [],
      sites: on.scr && on.sites ? SITES.map(([host, m]) => ({ host, minutes: Math.round(m * k) })) : [],
      categories: on.scr ? CATEGORIES.map(([key, f]) => {
        const hours = (items.fg.hours ?? z(24)).map((m) => Math.floor(m * f));
        return { key, minutes: hours.reduce((a, b) => a + b, 0), hours };
      }) : [],
      quiet: on.scr ? quiet : [],
      away: on.scr ? ([[day0 + 12.1 * 3600, day0 + 12.9 * 3600]] as Array<[number, number]>).filter(([a]) => a < end).map(([a, b]): [number, number] => [a, Math.min(b, end)]) : [],
    },
    her: {
      said: { total: items.line.today, self: items.say.today, replied: Math.round(items.say.today * 0.6) },
      lines: [
        { at: day0 + 13.08 * 3600, kind: 'self', text: '发票归好了，7 张，都在「报销 11 月」。要我顺手把金额加一下吗？' },
        { at: day0 + 11.37 * 3600, kind: 'reply', text: 'pypdfium2 是 Apache-2.0，商用没问题。我记在笔记里了。' },
        { at: day0 + 15.33 * 3600, kind: 'miss', text: '坐了一个半小时了，起来走两步？' },
      ].filter((l) => l.at <= end) as BriefDay['her']['lines'],
      touch: { pat: 3, pinch: 1, drag: 3, wheel: 2 },
      why: [
        { key: 'dispatch_review', label: 'dispatch_review', count: 2 },
        { key: 'stuck', label: 'stuck', count: 1 },
        { key: 'break', label: 'break', count: 1 },
        { key: 'comment', label: 'comment', count: 1 },
      ],
      motions: [
        { key: 'idle_screen', label: '看屏幕（待机）', count: 12 },
        { key: 'stretch', label: '伸懒腰', count: 7 },
        { key: 'sit_top', label: '坐窗顶', count: 6 },
        { key: 'wave', label: '挥手', count: 5 },
        { key: 'chin', label: '托腮', count: 4 },
        { key: 'type', label: '打字', count: 4 },
      ],
      desk: [
        { key: 'window_top', label: '停靠窗口顶部', count: 3, minutes: 40 },
        { key: 'edge', label: '停靠屏幕边缘', count: 2, minutes: 25 },
        { key: 'give_way', label: '避让前台窗口', count: 4, minutes: null },
        { key: 'greet', label: '欢迎交互', count: 2, minutes: null },
      ],
      tools: {
        enabled: on.agent,
        by_name: on.agent
          ? [
              { key: 'shell', label: '运行命令', count: 42 },
              { key: 'read', label: '读文件', count: 31 },
              { key: 'edit', label: '改文件', count: 12 },
              { key: 'browser', label: '浏览网页', count: 6 },
              { key: 'mcp', label: 'MCP 工具', count: 4 },
            ]
          : [],
        files_changed: on.agent ? 19 : 0,
        run_minutes: on.agent ? 72 : 0,
        asked: on.agent ? 3 : 0,
      },
      mood: Array.from({ length: Math.floor((today ? nowHour : 24) * 4) + 1 }, (_, q) => {
        const t = q / 4;
        return [day0 + t * 3600, +(0.55 + 0.25 * Math.sin((t - 9) / 4)).toFixed(3), +(0.2 + 0.15 * Math.sin((t - 6) / 5)).toFixed(3)];
      }),
      on_desk_min: Math.round(448 * share),
      places: [
        { type: 'sit', target: 'window', variant: 'tea', count: 3 },
        { type: 'sit', target: 'edge', variant: null, count: 2 },
        { type: 'short_walk', target: 'edge', variant: null, count: 9 },
        { type: 'perform', target: null, variant: null, count: 4 },
      ],
      clips: CLIPS.map(([key, label, plays, seconds]): BriefClip => ({ key, label, plays: Math.max(1, Math.round(plays * share)), seconds: Math.round(seconds * share) })),
      states: Object.fromEntries(STANCE_NAMES.map((st) => [st, stanceHours[st].reduce((a, b) => a + b, 0)])) as Record<Stance, number>,
      state_hours: stanceHours,
      seats: [{ start: day0 + 13.37 * 3600, end: Math.min(end, day0 + 14.1 * 3600) }].filter((x) => x.start < end),
    },
    errors: (items.err.hours ?? []).flatMap((count, h) => Array.from({ length: count }, () => h)).map((h, i) => ({ ...FAILED[i % FAILED.length]!, at: day0 + h * 3600 + 17 * 60 })),
    memories: [
      { at: day0 + 11.4 * 3600, text: '周报按项目分组，不按日期', pending: false },
      { at: day0 + 14.2 * 3600, text: '周末想去看展', pending: true },
    ].filter((m) => m.at <= end),
    masked: maskTotal ? [{ key: 'key', count: Math.ceil(maskTotal / 2) }, { key: 'email', count: Math.floor(maskTotal / 2) }].filter((m) => m.count > 0) : [],
    reminders: REMINDERS.map(([h, title]) => ({ title, due_at: day0 + h * 3600, state: day0 + h * 3600 <= end ? 'fulfilled' : 'armed' })),
  };
}

// Days back from today the app did not run in the demo: one this week, and the oldest of 30.
const UNRECORDED = (date: string) => {
  const back = Math.round((new Date(`${dayOf(appNow())}T12:00:00`).getTime() - new Date(`${date}T12:00:00`).getTime()) / 86400_000);
  return back === 2 || back >= 28;
};

/** The seeded day; on a day the app did not run, nothing counted, as agentd reads such a day back. */
function day(date: string, on: Record<BriefSwitch, boolean>): BriefDay {
  const d = build(date, on);
  if (!UNRECORDED(date)) return d;
  const none = <T extends object>(o: T) => Object.fromEntries(Object.keys(o).map((k) => [k, 0])) as T;
  return {
    ...d,
    items: Object.fromEntries(Object.entries(d.items).map(([id, it]) => [id, { ...it, today: 0, hours: it.hours && z(24) }])) as BriefDay['items'],
    focus: { ...d.focus, away_min: 0, longest: null, pauses: [], apps: [], sites: [], categories: [], quiet: [], away: [] },
    her: {
      ...d.her,
      said: none(d.her.said), lines: [], touch: none(d.her.touch), why: [], motions: [], desk: [],
      tools: { ...d.her.tools, by_name: [], files_changed: 0, run_minutes: 0, asked: 0 }, mood: [], on_desk_min: 0, places: [], clips: [],
      states: d.her.states && none(d.her.states), state_hours: d.her.state_hours && (Object.fromEntries(STANCE_NAMES.map((st) => [st, z(24)])) as Record<Stance, number[]>), seats: [],
    },
    errors: [], masked: [], reminders: [], memories: [],
  };
}

/** One day of a range: the same day /brief/day reads, by hour; all 0 on a day the app did not run. */
function rangeDay(d: BriefDay): BriefRangeDay {
  if (UNRECORDED(d.date)) return { date: d.date, recorded: false, active_min: z(24), said: z(24), tasks: z(24), total: { active_min: 0, said: 0, self: 0, replied: 0, done: 0, err: 0 } };
  const at = (id: BriefItemId) => d.items[id].hours ?? z(24);
  const said = at('say').map((v, h) => v + (at('turn')[h] ?? 0));
  return {
    date: d.date,
    recorded: true,
    active_min: at('fg'),
    said,
    tasks: at('done'),
    total: { active_min: d.items.fg.today, said: d.items.say.today + d.items.turn.today, self: d.items.say.today, replied: d.items.turn.today, done: d.items.done.today, err: d.items.err.today },
  };
}

function range(from: string, to: string, on: Record<BriefSwitch, boolean>): BriefRange {
  const days: BriefDay[] = [];
  for (let t = new Date(`${from}T12:00:00`).getTime(); dayOf(t) <= to; t += 86400_000) days.push(day(dayOf(t), on));
  const appsFrom = dayOf(new Date(`${to}T12:00:00`).getTime() - 6 * 86400_000);
  const recent = days.filter((d) => d.date >= appsFrom);
  const apps = new Map<string, number>();
  for (const d of recent) for (const a of d.focus.apps) apps.set(a.name, (apps.get(a.name) ?? 0) + a.minutes);
  const cats = new Map<string, number[]>();
  for (const d of days) for (const c of d.focus.categories) cats.set(c.key, (cats.get(c.key) ?? z(24)).map((v, h) => v + (c.hours[h] ?? 0)));
  const clips = new Map<string, BriefClip>();
  for (const d of days) {
    for (const c of d.her.clips) {
      const was = clips.get(c.key);
      clips.set(c.key, was ? { ...was, plays: was.plays + c.plays, seconds: was.seconds + c.seconds } : { ...c });
    }
  }
  const states = Object.fromEntries(STANCE_NAMES.map((st) => [st, days.reduce((a, d) => a + (d.her.states?.[st] ?? 0), 0)])) as Record<Stance, number>;
  return {
    from,
    to,
    partial: days.at(-1)?.partial ?? false,
    switches: on,
    days: days.map(rangeDay),
    categories: [...cats].map(([key, hours]) => ({ key, minutes: hours.reduce((a, b) => a + b, 0), hours })).sort((a, b) => b.minutes - a.minutes),
    apps: on.scr ? [...apps].map(([name, minutes]) => ({ name, minutes })).sort((a, b) => b.minutes - a.minutes).slice(0, 6) : [],
    apps_from: appsFrom > from ? appsFrom : from,
    states,
    clips: [...clips.values()].sort((a, b) => b.seconds - a.seconds).slice(0, 10),
  };
}

/** `board=1`: the day the mockup draws, read back whole as of 21:30 (the page's own clock stays the fixtures'). */
function boardDay(date: string): BriefDay {
  const base = build(date, Object.fromEntries(SWITCHES.map((s) => [s, true])) as Record<BriefSwitch, boolean>);
  const day0 = new Date(`${date}T00:00:00`).getTime() / 1000;
  const at = (h: number, m = 0) => day0 + h * 3600 + m * 60;
  const H = (...v: number[]) => [...z(8), ...v];
  const fg = H(8, 38, 47, 55, 25, 55, 45, 38, 52, 47, 18, 0, 29, 16, 17, 1);
  const item = (today: number, hours: number[] | null, yesterday: number | null = null, avg7: number | null = null) => ({ enabled: true, today, hours, yesterday, avg7 });
  const cats: Array<[string, number[]]> = [
    ['coding', H(5, 24, 29, 34, 16, 34, 28, 24, 32, 29, 4, 0, 7, 4, 4, 0)],
    ['chat', H(1, 7, 8, 10, 4, 10, 8, 7, 9, 8, 3, 0, 5, 3, 3, 0)],
    ['browsing', H(1, 3, 4, 4, 2, 4, 4, 3, 4, 4, 10, 0, 16, 9, 9, 1)],
    ['files', H(1, 4, 6, 7, 3, 7, 5, 4, 7, 6, 1, 0, 1, 0, 1, 0)],
  ];
  return {
    ...base,
    partial: false,
    items: {
      ...base.items,
      fg: item(491, fg, null, 340),
      done: item(5, null, 3, 5.1),
      err: item(1, null, 0, 0.6),
      mem: item(3, null, null, 3.4),
      voice: item(660, null),
      mask: item(3, null),
    },
    focus: {
      ...base.focus,
      apps: [{ name: 'Xcode', minutes: 125 }, { name: '终端', minutes: 92 }, { name: 'Safari', minutes: 58 }, { name: '飞书', minutes: 41 }, { name: 'Codex', minutes: 30 }, { name: '访达', minutes: 12 }],
      sites: [{ host: 'github.com', minutes: 32 }, { host: 'developer.apple.com', minutes: 14 }, { host: 'bilibili.com', minutes: 8 }],
      categories: cats.map(([key, hours]) => ({ key, minutes: hours.reduce((a, b) => a + b, 0), hours })),
      quiet: [
        { kind: 'meeting', start: at(10, 30), end: at(11) },
        { kind: 'pause', start: at(14, 30), end: at(15, 30) },
        { kind: 'meeting', start: at(16, 30), end: at(17, 20) },
      ],
      away: [[at(18, 40), at(20, 12)]],
    },
    her: {
      ...base.her,
      said: { total: 34, self: 6, replied: 5 },
      lines: [{ at: at(8, 51), kind: 'self', text: '上桌面，说了早上好' }],
      touch: { drag: 4, wheel: 9, pat: 2, pinch: 0 },
      why: [
        { key: 'break', label: 'break', count: 2 },
        { key: 'comment', label: 'comment', count: 2 },
        { key: 'water', label: 'water', count: 1 },
        { key: 'back', label: 'back', count: 1 },
      ],
      desk: [{ key: 'give_way', label: '避让前台窗口', count: 7, minutes: null }],
      on_desk_min: 462,
      states: { sit: 336, sit_window: 44, stand: 172, walk: 18 },
      state_hours: {
        sit: H(0, 32, 60, 54, 0, 0, 48, 60, 54, 0, 0, 0, 42, 54, 0, 0),
        sit_window: H(0, 0, 0, 0, 0, 38, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0),
        stand: H(9, 24, 0, 0, 39, 0, 0, 0, 0, 60, 40, 0, 0, 0, 0, 0),
        walk: H(0, 5, 0, 6, 0, 5, 6, 0, 6, 0, 0, 0, 6, 0, 0, 0),
      },
      seats: [{ start: at(13, 22), end: at(14, 6) }],
    },
    errors: [{ kind: 'task', id: 'task-board-err', title: '下载资源索引', reason: 'timeout', task_id: 'task-board-err', run_id: null, turn_id: null, trace_id: null, session_id: null, at: at(10, 15) }],
    masked: [{ key: 'key', count: 2 }, { key: 'email', count: 1 }],
    reminders: ([[10, 30, '站会'], [12, 0, '午餐'], [15, 0, '交报销单'], [16, 30, '周会']] as const).map(([h, m, title]) => ({ title, due_at: at(h, m), state: 'fulfilled' })),
    memories: [
      { at: at(14, 24), text: '周报按项目分组，不按日期', pending: false },
      { at: at(19, 48), text: '每周五下午不排会', pending: true },
      { at: at(21, 6), text: '周末想去看展', pending: true },
    ],
  };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const switches = (query: URLSearchParams) => {
  const sw = query.get('sw') ?? hashParam('sw');
  const on = Object.fromEntries(SWITCHES.map((s) => [s, sw == null || sw.split(',').includes(s)])) as Record<BriefSwitch, boolean>;
  // brief_day.py `_switches`: sites only while read is on.
  return { ...on, sites: on.sites && on.read };
};

export const routes: MockRoute[] = [
  {
    method: 'GET',
    path: '/brief/day',
    handler: ({ query }) => {
      const date = query.get('date') ?? '';
      if (!DATE.test(date)) return { status: 400, body: { error: 'invalid_date' } };
      return { status: 200, body: day(date, switches(query)) };
    },
  },
  {
    method: 'GET',
    path: '/brief/range',
    handler: ({ query }) => {
      const from = query.get('from') ?? '';
      const to = query.get('to') ?? '';
      if (!DATE.test(from) || !DATE.test(to)) return { status: 400, body: { error: 'invalid_date' } };
      if (to < from) return { status: 400, body: { error: 'invalid_range' } };
      if ((new Date(`${to}T12:00:00`).getTime() - new Date(`${from}T12:00:00`).getTime()) / 86400_000 >= 31) return { status: 400, body: { error: 'range_too_long' } };
      return { status: 200, body: range(from, to, switches(query)) };
    },
  },
];

/** `board=1` in the page address: /brief/day answers the mockup's day; /brief/range stays as above. */
export const boardRoutes: MockRoute[] = [
  {
    method: 'GET',
    path: '/brief/day',
    handler: ({ query }) => {
      const date = query.get('date') ?? '';
      if (!DATE.test(date)) return { status: 400, body: { error: 'invalid_date' } };
      return { status: 200, body: boardDay(date) };
    },
  },
];
