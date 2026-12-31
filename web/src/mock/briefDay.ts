// GET /brief/day?date=YYYY-MM-DD and GET /brief/range?from=&to=：今天按假数据钟点截断，别的日子按日期种子缩放同一模板，
// 所以多天读回的每一天和单天读回的同一天对得上；请求或页面地址里的 sw=scr,voice 只开列出的开关（演示用）。
import { appNow } from '../bridge/clock';
import { dayKey } from '../domain/time';
import type { WireBriefError } from '../domain/wire';
import type { BriefClip, BriefDay, BriefRange, BriefRangeDay, BriefSwitch, Stance } from '../pages/overview/briefDay';
import { seeded } from './fixtures';
import { C2, C3, T4 } from './fixtures/ids';
import { never } from './respond';
import type { MockRoute } from './types';
import { hashQuery, pageAsks } from '../ui/pageQuery';

const SWITCHES: BriefSwitch[] = ['scr', 'read', 'sites', 'shot', 'code', 'agent', 'voice'];
const z = (n: number) => Array.from({ length: n }, () => 0);
// 一天的模板，下标是钟点；8 点前和 22 点后是 0。
// out：她在桌面上的钟点。
const SHAPE = {
  done: [...z(10), 1, 2, 0, 1, 1, 1, 1, 0, 1, 0, 0, 0, 0, 0],
  err: [...z(10), 1, ...z(13)],
  turn: [...z(8), 1, 4, 3, 2, 1, 5, 4, 3, 2, 1, 0, 2, 3, 1, 0, 0],
  fg: [...z(8), 12, 48, 55, 52, 20, 35, 58, 54, 50, 41, 18, 0, 22, 35, 10, 0],
  say: [...z(9), 1, 0, 1, 0, 1, 1, 1, 1, 0, 0, 1, 0, 0, 0, 0],
  out: [...z(8), 3, 6, 5, 7, 2, 6, 8, 9, 6, 5, 2, 0, 3, 4, 1, 0],
  voice: [...z(9), 50, 40, 60, 0, 70, 120, 80, 30, 20, 0, 20, 30, 0, 0, 0],
  mem: [...z(9), 1, 1, 0, 0, 1, 1, 1, 0, 0, 0, 1, 0, 0, 0, 0],
  mask: [...z(9), 2, 3, 1, 0, 2, 3, 1, 1, 0, 0, 1, 0, 0, 0, 0],
};
// `errors` takes these in turn, one per error `items.err` counts.
const FAILED: Array<Omit<WireBriefError, 'at'>> = [
  { kind: 'turn', id: 'line-mock-err1', title: null, reason: 'timeout', task_id: null, run_id: 'line-mock-err1', turn_id: 'line-mock-err1', trace_id: '5f1c0e7a-2b3d-4c8e-9a10-0d4e6b7c8a91', session_id: null },
  { kind: 'task', id: 'task-mock-err1', title: '整理 11 月发票', reason: 'verify_failed', task_id: 'task-mock-err1', run_id: 'run-mock-err1', turn_id: null, trace_id: null, session_id: null },
  { kind: 'session', id: 'claude:mock-session', title: null, reason: 'error', task_id: null, run_id: null, turn_id: null, trace_id: null, session_id: 'claude:mock-session' },
];
// The day's reminders by hour.
const REMINDERS: Array<[number, string]> = [[15, '交报销单'], [21, '给绿萝浇水']];
const DONE: Array<[string, string[]]> = [['生成 Metal 渲染基准报告', ['渲染基准报告.md']], ['统计 10 月开销', ['10 月开销.xlsx']], ['修 HostLink 断线重连', []], ['核对引用来源', ['引用清单.md', '原文.pdf']], ['整理会议纪要', ['会议纪要.md']], ['清理下载目录', []], ['翻译发布说明', ['发布说明.md']], ['更新依赖清单', []], ['归类发票', ['发票汇总.xlsx']]];
const TALKS: Array<[number, string, string, number]> = [[9.17, C3, '十月开销', 4], [11.63, C2, 'HostLink 断线', 6]];
const AVG = { done: 5.1, mem: 3.4, cost: 1.12 };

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

function build(date: string, on: Record<BriefSwitch, boolean>): BriefDay {
  const now = appNow();
  const today = dayKey(now) === date;
  const nowHour = new Date(now).getHours() + new Date(now).getMinutes() / 60;
  const day0 = new Date(`${date}T00:00:00`).getTime() / 1000;
  const end = today ? now / 1000 : day0 + 86400;
  const r = seeded(Number(date.replaceAll('-', '')));
  const k = today ? 1 : 0.6 + r() * 0.7;
  const hourly = (shape: number[]) => shape.map((v, h) => (today && h > nowHour ? 0 : Math.round(v * k * (today ? 1 : 0.7 + r() * 0.6))));
  const count = (shape: number[]) => hourly(shape).reduce((a, b) => a + b, 0);
  const errHours = hourly(SHAPE.err);
  const self = count(SHAPE.say);
  const done = (on.agent || on.code ? hourly(SHAPE.done) : z(24)).flatMap((n, h) => Array.from({ length: n }, (_, i) => day0 + h * 3600 + (12 + 9 * i) * 60))
    .map((at, i) => ({ id: i ? `mock-done-${i}` : T4, title: DONE[i % DONE.length]![0], at, files: DONE[i % DONE.length]![1] }));
  const items: BriefDay['items'] = {
    done: { enabled: on.agent || on.code, today: done.length, avg7: AVG.done, yesterday: Math.round(AVG.done * 1.1) },
    err: { today: errHours.reduce((a, b) => a + b, 0) },
    fg: { hours: on.scr ? hourly(SHAPE.fg) : z(24) },
    voice: { enabled: on.voice, today: on.voice ? count(SHAPE.voice) : 0 },
    mem: { today: count(SHAPE.mem), avg7: AVG.mem },
    cost: { today: +(1.31 * (today ? 0.64 : k)).toFixed(2), avg7: AVG.cost },
    mask: { enabled: on.scr || on.shot, today: on.scr || on.shot ? count(SHAPE.mask) : 0 },
  };
  const fgMin = items.fg.hours.reduce((a, b) => a + b, 0);
  const share = today ? Math.min(1, nowHour / 22) : k;
  const quiet = (
    [
      [10.5, 11],
      [14.5, 15.5],
      [16.5, 17.33],
    ] as const
  )
    .map(([a, b]) => ({ start: day0 + a * 3600, end: Math.min(end, day0 + b * 3600) }))
    .filter((q) => q.end > q.start);
  const maskTotal = items.mask.today;
  // She is out the hours the user is at the computer: most of the hour in one stance, a little in the next.
  const stanceHours = Object.fromEntries(STANCE_NAMES.map((st) => [st, z(24)])) as Record<Stance, number[]>;
  SHAPE.out.forEach((v, h) => {
    if (v === 0 || (today && h > nowHour)) return;
    const main = STANCE_AT(h);
    stanceHours[main][h] = 44;
    stanceHours[STANCE_NAMES[(STANCE_NAMES.indexOf(main) + 2) % 4]!][h] = 9;
  });
  return {
    date,
    switches: on,
    items,
    focus: {
      enabled: on.scr,
      apps: on.scr ? APPS.map(([name, m]) => ({ name, minutes: Math.round((m * fgMin) / APP_TOTAL) })) : [],
      sites: on.scr && on.sites ? SITES.map(([host, m]) => ({ host, minutes: Math.round(m * k) })) : [],
      categories: on.scr ? CATEGORIES.map(([key, f]) => {
        const hours = items.fg.hours.map((m) => Math.floor(m * f));
        return { key, minutes: hours.reduce((a, b) => a + b, 0), hours };
      }) : [],
      quiet: on.scr ? quiet : [],
      away: on.scr ? ([[day0 + 12.1 * 3600, day0 + 12.9 * 3600]] as Array<[number, number]>).filter(([a]) => a < end).map(([a, b]): [number, number] => [a, Math.min(b, end)]) : [],
    },
    her: {
      said: { total: self + count(SHAPE.turn), self },
      lines: [
        { at: day0 + 13.08 * 3600, kind: 'self', text: '发票归好了，7 张，都在「报销 11 月」。要我顺手把金额加一下吗？' },
        { at: day0 + 11.37 * 3600, kind: 'reply', text: 'pypdfium2 是 Apache-2.0，商用没问题。我记在笔记里了。' },
        { at: day0 + 15.33 * 3600, kind: 'miss', text: '坐了一个半小时了，起来走两步？' },
      ].filter((l) => l.at <= end) as BriefDay['her']['lines'],
      touch: { pat: 3, pinch: 1, drag: 3, splash: 2 },
      why: [
        { key: 'succeeded', count: 1 },
        { key: 'interrupted', count: 1 },
        { key: 'stuck', count: 1 },
        { key: 'break', count: 1 },
        { key: 'comment', count: 1 },
      ],
      give_way: 4,
      on_desk_min: Math.round(448 * share),
      clips: CLIPS.map(([key, label, plays, seconds]): BriefClip => ({ key, label, plays: Math.max(1, Math.round(plays * share)), seconds: Math.round(seconds * share) })),
      states: Object.fromEntries(STANCE_NAMES.map((st) => [st, stanceHours[st].reduce((a, b) => a + b, 0)])) as Record<Stance, number>,
      state_hours: stanceHours,
      seats: [{ start: day0 + 13.37 * 3600, end: Math.min(end, day0 + 14.1 * 3600) }].filter((x) => x.start < end),
    },
    done,
    talks: TALKS.map(([h, id, title, turns]) => ({ id, title, at: day0 + h * 3600, turns })).filter((x) => x.at <= end),
    errors: errHours.flatMap((count, h) => Array.from({ length: count }, () => h)).map((h, i) => ({ ...FAILED[i % FAILED.length]!, at: day0 + h * 3600 + 17 * 60 })),
    memories: [
      { at: day0 + 11.4 * 3600, text: '周报按项目分组，不按日期' },
      { at: day0 + 14.2 * 3600, text: '周末想去看展' },
    ].filter((m) => m.at <= end),
    masked: maskTotal ? [{ key: 'key', count: Math.ceil(maskTotal / 2) }, { key: 'email', count: Math.floor(maskTotal / 2) }].filter((m) => m.count > 0) : [],
    reminders: REMINDERS.map(([h, title]) => ({ title, at: day0 + h * 3600, state: day0 + h * 3600 <= end ? 'done' : 'on' })),
  };
}

// Days back from today the app did not run in the demo: one this week, and the oldest of 30.
const UNRECORDED = (date: string) => {
  const back = Math.round((new Date(`${dayKey(appNow())}T12:00:00`).getTime() - new Date(`${date}T12:00:00`).getTime()) / 86400_000);
  return back === 2 || back >= 28;
};

/** The seeded day; on a day the app did not run, nothing counted, as agentd reads such a day back. */
function day(date: string, on: Record<BriefSwitch, boolean>): BriefDay {
  const d = build(date, on);
  if (!UNRECORDED(date)) return d;
  const none = <T extends object>(o: T) => Object.fromEntries(Object.keys(o).map((k) => [k, 0])) as T;
  return {
    ...d,
    items: { ...(Object.fromEntries(Object.entries(d.items).map(([id, it]) => [id, { ...it, today: 0 }])) as unknown as BriefDay['items']), fg: { hours: z(24) } },
    focus: { ...d.focus, apps: [], sites: [], categories: [], quiet: [], away: [] },
    her: {
      ...d.her,
      said: none(d.her.said), lines: [], touch: none(d.her.touch), why: [], give_way: 0, on_desk_min: 0, clips: [],
      states: none(d.her.states), state_hours: (Object.fromEntries(STANCE_NAMES.map((st) => [st, z(24)])) as Record<Stance, number[]>), seats: [],
    },
    done: [], talks: [], errors: [], masked: [], reminders: [], memories: [],
  };
}

function rangeDay(d: BriefDay): BriefRangeDay {
  if (UNRECORDED(d.date)) return { date: d.date, recorded: false, active_min: z(24), total: { active_min: 0, said: 0, self: 0, replied: 0, done: 0, err: 0, mem: 0, cost: 0 } };
  const { total: said, self } = d.her.said;
  return {
    date: d.date,
    recorded: true,
    active_min: d.items.fg.hours,
    total: { active_min: d.items.fg.hours.reduce((a, b) => a + b, 0), said, self, replied: said - self, done: d.items.done.today, err: d.items.err.today, mem: d.items.mem.today, cost: d.items.cost.today },
  };
}

function range(from: string, to: string, on: Record<BriefSwitch, boolean>): BriefRange {
  const days: BriefDay[] = [];
  for (let t = new Date(`${from}T12:00:00`).getTime(); dayKey(t) <= to; t += 86400_000) days.push(day(dayKey(t), on));
  const appsFrom = dayKey(new Date(`${to}T12:00:00`).getTime() - 6 * 86400_000);
  const recent = days.filter((d) => d.date >= appsFrom);
  const apps = new Map<string, number>();
  for (const d of recent) for (const a of d.focus.apps) apps.set(a.name, (apps.get(a.name) ?? 0) + a.minutes);
  const clips = new Map<string, BriefClip>();
  for (const d of days) {
    for (const c of d.her.clips) {
      const was = clips.get(c.key);
      clips.set(c.key, was ? { ...was, plays: was.plays + c.plays, seconds: was.seconds + c.seconds } : { ...c });
    }
  }
  const states = Object.fromEntries(STANCE_NAMES.map((st) => [st, days.reduce((a, d) => a + d.her.states[st], 0)])) as Record<Stance, number>;
  return {
    from,
    to,
    switches: on,
    days: days.map(rangeDay),
    apps: on.scr ? [...apps].map(([name, minutes]) => ({ name, minutes })).sort((a, b) => b.minutes - a.minutes).slice(0, 6) : [],
    apps_from: appsFrom > from ? appsFrom : from,
    states,
    clips: [...clips.values()].sort((a, b) => b.seconds - a.seconds).slice(0, 10),
  };
}

const switches = (query: URLSearchParams) => {
  const sw = query.get('sw') ?? hashQuery().get('sw');
  const on = Object.fromEntries(SWITCHES.map((s) => [s, sw == null || sw.split(',').includes(s)])) as Record<BriefSwitch, boolean>;
  // brief_day.py `_switches`: sites only while read is on.
  return { ...on, sites: on.sites && on.read };
};

const loading = () => (pageAsks('overview', 'state') === 'loading' ? never() : null);

export const routes: MockRoute[] = [
  {
    method: 'GET',
    path: '/brief/day',
    handler: ({ query }) => loading() ?? ({ status: 200, body: day(query.get('date')!, switches(query)) }),
  },
  {
    method: 'GET',
    path: '/brief/range',
    handler: ({ query }) => loading() ?? ({ status: 200, body: range(query.get('from')!, query.get('to')!, switches(query)) }),
  },
];
