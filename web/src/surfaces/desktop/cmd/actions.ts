// Her wheel's action table: 8 slots a level. 动作, 免打扰, 展示, 位置与大小 and 玩法 open their level in place, 动作's 舞蹈 and 姿态 theirs;
// the rest run at once.
import { giftAction } from '../../../../../protocol/ui-bridge/desktop.mts';
import type { AvatarAction, DesktopState } from '../../../bridge';
import { formatElapsed, nextMorning } from '../../../domain';
import { formatClock } from '../../../../../protocol/ui-bridge/time.mts';
import i18next from '../../../i18n';
import type { NavTarget } from '../../../shell/nav';
import { offReason, switchRoute } from '../../../shell/switches';
import type { GameWheelItem } from '../../../ui/game/GameWheel';

export type CmdActionId =
  | 'goChat' | 'resize' | 'quiet' | 'quietEnd' | 'hide' | 'photo' | 'home' | 'view' | 'place' | 'roam' | 'actions' | 'stop'
  | 'dances' | 'dance' | 'playlist' | 'goMmd' | 'goGenerate' | 'goMocap' | 'playCards' | 'goFeatures' | 'play' | 'poses' | 'gift' | 'pose'
  | 'framing' | 'adjustCamera' | 'quietFor' | 'quietCustom' | 'meeting' | 'pauseObserve'
  | 'collaborate' | 'setupShare' | 'stopShare';

/** The levels under the first, named as the slot that opens each. */
export type CmdLevel = Extract<CmdActionId, 'quiet' | 'view' | 'place' | 'actions' | 'dances' | 'poses' | 'play'>;

export interface CmdItem extends GameWheelItem {
  id: CmdActionId;
  /** The main window page the item opens. */
  to?: NavTarget;
  /** A dance in her saved setlist, or 播放歌单: the index from which the list plays. */
  start?: number;
  /** A dance outside her setlist: its action id, played on its own. */
  play?: string;
  /** A pose: its row's action id, null for 自动. */
  pose?: string | null;
  /** 免打扰's length in minutes; null is 到明早 7 点. */
  minutes?: number | null;
}

/** How many dances 舞蹈's level holds; 打开 MMD 页 takes its last slot. */
const DANCES = 7;

/** Why 送礼物 cannot play with her action list, as the shell would refuse it; null when it can. */
export function giftOff(actions: readonly AvatarAction[]): string | null {
  const gift = giftAction(actions);
  if (!gift || gift.missing) return gift?.missingReason || i18next.t('surfaces:ring.noGift');
  return null;
}

/** What 免打扰's slot ends: quiet, 开会, and observation's pause while 屏幕感知 is on (agentd refuses the pause route with it off). */
export function quietHeld(s: Pick<DesktopState, 'quietUntil' | 'meeting' | 'pausedUntil' | 'plugins'> | null, now: number): { quiet: boolean; meeting: boolean; paused: boolean } {
  return {
    quiet: s?.quietUntil != null && s.quietUntil > now,
    meeting: s?.meeting === true,
    paused: s?.pausedUntil != null && s.pausedUntil > now && s.plugins.includes('screen_awareness'),
  };
}

/** 更多功能: the 功能 page, where every plug-in is turned on and opened. */
const moreItem = (): CmdItem => ({ id: 'goFeatures', label: i18next.t('surfaces:ring.moreFeatures'), icon: 'hand', desc: i18next.t('surfaces:ring.moreFeaturesDesc'), to: { page: 'features' } });

/** 玩法's entries, in order: 动作生成 and 视频动捕 (greyed with why while their plug-in is off, then opening its switch on 功能), then from the plug-ins that are on 打牌
 *  and 协作 (on the saved scope, greyed with why while it cannot start); developer mode shows 协作 with its plug-in off too, and adds 协作设置. */
function playEntries(s: DesktopState | null, developer: boolean, now: number): CmdItem[] {
  const plugins = s?.plugins ?? [];
  const t = i18next.t;
  const held = quietHeld(s, now);
  const off = !plugins.includes('screen_live') ? offReason('screen_live')
    : s?.hidden ? t('surfaces:ring.shareHidden')
    : held.quiet || held.meeting || held.paused ? t('surfaces:ring.sharePaused') : null;
  return [
    { id: 'goGenerate', label: t('surfaces:ring.goGenerate'), icon: 'bolt', desc: t('surfaces:ring.goGenerateDesc'), to: { page: 'character', pane: 'motion', view: 'generate' }, ...(!plugins.includes('motion_generation') && { off: offReason('motion_generation'), offRuns: true, to: switchRoute('motion_generation') }) },
    { id: 'goMocap', label: t('surfaces:ring.goMocap'), icon: 'eye', desc: t('surfaces:ring.goMocapDesc'), to: { page: 'character', pane: 'mmd', view: 'mocap' }, ...(!plugins.includes('motion_capture') && { off: offReason('motion_capture'), offRuns: true, to: switchRoute('motion_capture') }) },
    ...(plugins.includes('card_game') ? [{ id: 'playCards', label: t('surfaces:ring.goPlay'), icon: 'star', desc: t('surfaces:ring.goPlayDesc') } satisfies CmdItem] : []),
    ...(developer || plugins.includes('screen_live')
      ? [{ id: 'collaborate', label: t('surfaces:ring.collaborate'), icon: 'look', desc: t('surfaces:ring.shareHint'), ...(off && { off }) } satisfies CmdItem] : []),
    ...(developer ? [{ id: 'setupShare', label: t('surfaces:ring.setupShare'), icon: 'tune', to: switchRoute('screen_live') } satisfies CmdItem] : []),
  ];
}

/** The wheel's 8 fixed slots clockwise from the top, the four on the axes the ones used most: 动作 (停止 while she plays, named from her
 *  `actions`), 免打扰 (opens quietItems; 结束免打扰 while quiet, 开会 or the pause holds), 展示, 隐藏, 位置与大小 (回到屏幕底 in bust), 打开对话
 *  (an empty slot while no chat kernel runs), 送礼物 (off with `gift`, why it cannot play) and 玩法 (playItems; 停止共享 while sharing). */
export function wheelItems(s: DesktopState | null, now = Date.now(), actions: readonly AvatarAction[] = [], gift: string | null = null): (CmdItem | null)[] {
  const held = quietHeld(s, now);
  const t = i18next.t;
  return [
    s?.playing != null
      ? { id: 'stop', label: t('surfaces:ring.stop'), icon: 'stop', desc: actions.find((a) => a.id === s.playing)?.label ?? s.playing, on: true }
      : { id: 'actions', label: t('common:nav.motions'), icon: 'play', deeper: true },
    held.quiet || held.meeting || held.paused
      ? { id: 'quietEnd', label: t('surfaces:ring.quietEnd'), icon: 'moon', desc: t(held.quiet || held.meeting ? 'surfaces:ring.quietEndDesc' : 'surfaces:ring.observeResumeDesc'), on: true }
      : { id: 'quiet', label: t('surfaces:ring.quiet'), icon: 'moon', deeper: true },
    { id: 'view', label: t('surfaces:ring.view'), icon: 'g-image', deeper: true },
    { id: 'hide', label: t('surfaces:ring.hide'), icon: 'privacy', desc: t('surfaces:ring.hideDesc') },
    // 半身 has one thing to place: back to the bottom of her screen. Her size is in 调整半身.
    s?.framing === 'bust' ? { id: 'home', label: t('surfaces:ring.home'), icon: 'loc', desc: t('surfaces:ring.homeDesc') }
      : { id: 'place', label: t('surfaces:ring.place'), icon: 'tune', deeper: true },
    s?.plugins.some((p) => p === 'light_ai' || p === 'harness_bridge')
      ? { id: 'goChat', label: t('surfaces:ring.goChat'), icon: 'g-chat', desc: t('surfaces:ring.goChatDesc'), to: { page: 'chat' } }
      : null,
    { id: 'gift', label: t('surfaces:ring.gift'), icon: 'redeem', desc: t('surfaces:ring.giftDesc'), ...(gift != null && { off: gift }) },
    s?.live?.on || s?.live?.phase === 'starting'
      ? { id: 'stopShare', label: t('surfaces:ring.stopShare'), icon: 'stop', desc: liveLabel(s.live), on: true }
      : { id: 'play', label: t('surfaces:ring.play'), icon: 'star', deeper: true },
  ];
}

/** 玩法's level: 舞蹈 while it is on, then the entries of its plug-ins that are on (playEntries), then 更多功能. */
export function playItems(s: DesktopState | null, developer = false, now = Date.now()): CmdItem[] {
  return [
    ...((s?.plugins.includes('dance') ?? true)
      ? [{ id: 'goMmd', label: i18next.t('common:nav.dance'), icon: 'radio', desc: i18next.t('surfaces:ring.goMmdDesc'), to: { page: 'character', pane: 'mmd' } } satisfies CmdItem]
      : []),
    ...playEntries(s, developer, now),
    moreItem(),
  ];
}

export function liveLabel(live: NonNullable<DesktopState['live']>): string {
  const t = i18next.t;
  const phase = live.phase === 'starting' || live.phase === 'paused' ? live.phase
    : live.phase === 'failed' || live.capture_error ? 'error'
    : live.phase === 'idle' || live.phase === 'stopped' ? 'waiting' : live.phase;
  return [t(`surfaces:live.${live.scope}`), t(`surfaces:live.${phase}`)].join(' │ ');
}

/** 免打扰's level: three lengths, each saying when it ends, 自定义时长 (its card), 开会 until it is ended, and 暂停观察 1 小时,
 *  greyed with why while 屏幕感知 is off. */
export function quietItems(s: DesktopState | null, now = Date.now()): CmdItem[] {
  const t = i18next.t;
  const until = (at: number) => t('surfaces:ring.until', { time: formatClock(at) });
  const HOUR = 60 * 60_000;
  return [
    { id: 'quietFor', label: t('surfaces:ring.halfHour'), icon: 'moon', minutes: 30, desc: until(now + HOUR / 2) },
    { id: 'quietFor', label: t('surfaces:ring.hour'), icon: 'moon', minutes: 60, desc: until(now + HOUR) },
    { id: 'quietFor', label: t('surfaces:ring.morning'), icon: 'moonz', minutes: null, desc: until(nextMorning(now)) },
    { id: 'quietCustom', label: t('surfaces:ring.custom'), icon: 'tune' },
    { id: 'meeting', label: t('surfaces:ring.meeting'), icon: 'bell', desc: t('surfaces:ring.meetingDesc') },
    {
      id: 'pauseObserve',
      label: t('surfaces:ring.pauseObserve'),
      icon: 'eye',
      desc: until(now + HOUR),
      ...(!s?.plugins.includes('screen_awareness') && { off: offReason('screen_awareness') }),
    },
  ];
}

/** 展示's level: 半身 (on in bust), 调整镜头 (调整半身 in bust, where it also sizes and places her box) and 拍照, greyed while her renderer lists no `capture`. */
export function viewItems(s: DesktopState | null): CmdItem[] {
  return [
    { id: 'framing', label: i18next.t('surfaces:ring.framing'), icon: 'user', on: s?.framing === 'bust' },
    s?.framing === 'bust' ? { id: 'adjustCamera', label: i18next.t('surfaces:ring.adjustBust'), icon: 'grid', desc: i18next.t('surfaces:ring.adjustBustDesc') }
      : { id: 'adjustCamera', label: i18next.t('surfaces:ring.adjustCamera'), icon: 'grid' },
    { id: 'photo', label: i18next.t('surfaces:photo.title'), icon: 'eye', desc: i18next.t('surfaces:ring.photoDesc'), ...(s?.capture === false && { off: i18next.t('surfaces:shared.noCapture') }) },
  ];
}

/** 位置与大小's level, 全身's only: 调整大小, 重置位置 and 自由活动. */
export function placeItems(s: DesktopState | null): CmdItem[] {
  const t = i18next.t;
  return [
    { id: 'resize', label: t('surfaces:ring.resize'), icon: 'tune', desc: t('surfaces:ring.resizeDesc') },
    { id: 'home', label: t('surfaces:ring.home'), icon: 'loc', desc: t('surfaces:ring.homeDesc') },
    { id: 'roam', label: t('surfaces:ring.roam'), icon: 'sync', desc: t(s?.freeRoam ? 'surfaces:ring.roamOn' : 'surfaces:ring.roamOff'), on: s?.freeRoam === true },
  ];
}

/** 动作's level, with no holes: 舞蹈 and 播放歌单 (off while her setlist holds no dance she has) while 舞蹈 is on, and 姿态 (off while
 *  her renderer has no poses). */
export function actionItems(s: DesktopState | null, setlist: readonly string[], actions: readonly AvatarAction[]): CmdItem[] {
  const dance = s?.plugins.includes('dance') ?? true;
  return [
    ...(dance ? [{ id: 'dances', label: i18next.t('surfaces:ring.dances'), icon: 'play', deeper: true } satisfies CmdItem] : []),
    ...(dance ? [{ id: 'playlist', label: i18next.t('surfaces:ring.playlist'), icon: 'radio', desc: i18next.t('surfaces:ring.playlistDesc'), start: 0, ...(setlistDances(setlist, actions).length === 0 && { off: i18next.t('surfaces:ring.emptySetlist') }) } satisfies CmdItem] : []),
    // The shell's reason for a renderer that lists no `poses` (app/electron camera/pose.ts `FAILURES.unsupported`).
    s?.poses ? { id: 'poses', label: i18next.t('surfaces:ring.poses'), icon: 'pin', deeper: true } : { id: 'poses', label: i18next.t('surfaces:ring.poses'), icon: 'pin', off: i18next.t('surfaces:ring.noPoses') },
  ];
}

/** A dance her renderer can play: the shell's `playsAlone` skips the others (app/electron ops/avatar.ts). */
const playable = (a: AvatarAction) => a.playable !== false;

/** Her setlist's dances as her MMD page lists them: the `mmd_` ids she has and can play, each keeping its place in the saved list. */
function setlistDances(setlist: readonly string[], actions: readonly AvatarAction[]): { a: AvatarAction; start: number }[] {
  return setlist.flatMap((id, start) => {
    const a = id.startsWith('mmd_') ? actions.find((x) => x.id === id) : undefined;
    return a && playable(a) ? [{ a, start }] : [];
  });
}

/** 舞蹈's level: her setlist's dances in its order, each once, then her other `mmd_` dances in her list's order, 7 at most with
 *  the one playing marked and a shorter list leaving holes; 打开 MMD 页 at 08. */
export function danceItems(s: DesktopState | null, setlist: readonly string[], actions: readonly AvatarAction[]): (CmdItem | null)[] {
  const listed = setlistDances(setlist, actions).filter((d, i, all) => all.findIndex((x) => x.a.id === d.a.id) === i);
  const rest = actions.filter((a) => a.id.startsWith('mmd_') && playable(a) && !listed.some((d) => d.a.id === a.id)).map((a) => ({ a, start: undefined }));
  const dances = [...listed, ...rest].slice(0, DANCES);
  return [
    ...Array.from({ length: DANCES }, (_, i): CmdItem | null => {
      const d = dances[i];
      return d
        ? {
            id: 'dance',
            label: d.a.label,
            icon: 'play',
            desc: d.a.durationS != null ? formatElapsed(d.a.durationS * 1000) : '',
            ...(d.start === undefined ? { play: d.a.id } : { start: d.start }),
            on: s?.playing === d.a.id,
          }
        : null;
    }),
    { id: 'goMmd', label: i18next.t('surfaces:ring.goMmd'), icon: 'ext', desc: i18next.t('surfaces:ring.goMmdDesc'), to: { page: 'character', pane: 'mmd' } },
  ];
}

/** 姿态's level: 自动, then her pose slots in menu order; the held one is marked, 自动 while none is, and one she cannot take is
 *  greyed with why. */
export function poseItems(s: DesktopState | null): CmdItem[] {
  const poses = s?.poses;
  if (!poses) return [];
  return [
    { id: 'pose', label: i18next.t('surfaces:shared.auto'), icon: 'refresh', pose: null, on: poses.current === null },
    ...poses.slots.map((p): CmdItem => ({
      id: 'pose',
      label: p.title,
      icon: 'pin',
      pose: p.id,
      on: p.id !== null && p.id === poses.current,
      ...(p.reason !== null && { off: p.reason }),
    })),
  ];
}

/** 待处理 in the console: questions, approvals and results in agentd's `/desktop/presence`, counting the rows past the first 3. */
export function pendingCount(presence: unknown, live?: DesktopState['live']): number {
  let n = live?.on && live.pending ? 1 : 0;
  const pending = (presence as { pending?: Record<string, unknown> } | null)?.pending;
  if (!pending || typeof pending !== 'object') return n;
  for (const key of ['questions', 'approvals', 'results']) {
    const rows = pending[key];
    const more = pending[`${key}_more`];
    n += (Array.isArray(rows) ? rows.length : 0) + (typeof more === 'number' ? more : 0);
  }
  return n;
}
