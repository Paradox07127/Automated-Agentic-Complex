// Her wheel's action table: 8 slots a level.
import { giftAction } from '../../../../../protocol/ui-bridge/desktop.mts';
import type { AvatarAction, DesktopState } from '../../../bridge';
import { setMeeting, setQuiet } from '../../../bridge/agentd';
import type { ShownDesktopState } from '../hooks/useDesktopState';
import { formatElapsed, nextMorning } from '../../../domain';
import { formatClock } from '../../../../../protocol/ui-bridge/time.mts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';
import i18next from '../../../i18n';
import type { NavTarget } from '../../../shell/nav';
import { offReason, switchRoute } from '../../../shell/switches';
import type { GameWheelItem } from '../../../ui/game/GameWheel';
import { count } from '../tags/presence';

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

/** 结束免打扰 of the wheel and ⌘K: whether quiet, 开会 and the pause that `resume` lifts all ended. */
export async function endQuiet(resume: (() => Promise<boolean>) | null): Promise<boolean> {
  // In this order: ending quiet gives 开会 back as it was before it.
  const until = await setQuiet(null);
  const inMeeting = await setMeeting(false);
  const resumed = !resume || (await resume());
  return until === null && !inMeeting && resumed;
}

/** The wheel's 8 fixed slots clockwise from the top, the four on the axes the ones used most. `actions` names what she plays;
 *  `gift` is why 送礼物 cannot play; 打开对话 leaves its slot empty while no chat kernel runs. */
export function wheelItems(s: DesktopState | null, actions: readonly AvatarAction[], gift: string | null): (CmdItem | null)[] {
  const held = quietHeld(s, Date.now());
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
      ? { id: 'goChat', label: t('surfaces:ring.goChat'), icon: 'send', desc: t('surfaces:ring.goChatDesc'), to: { page: 'chat' } }
      : null,
    { id: 'gift', label: t('surfaces:ring.gift'), icon: 'redeem', desc: t('surfaces:ring.giftDesc'), ...(gift != null && { off: gift }) },
    s?.live?.on || s?.live?.phase === 'starting'
      ? { id: 'stopShare', label: t('surfaces:ring.stopShare'), icon: 'stop', desc: liveLabel(s.live), on: true }
      : { id: 'play', label: t('surfaces:ring.play'), icon: 'star', deeper: true },
  ];
}

/** 玩法's level. 动作生成 and 视频动捕 stay with their plug-in off, greyed with why, and then open its switch on 功能; 舞蹈, 打牌 and
 *  协作 show while theirs is on. Developer mode shows 协作 always, and adds 协作设置. */
export function playItems(s: ShownDesktopState | null, developer: boolean): CmdItem[] {
  const plugins = s?.plugins ?? [];
  const t = i18next.t;
  const held = quietHeld(s, Date.now());
  const off = !plugins.includes('screen_live') ? offReason('screen_live')
    : s?.hidden ? t('surfaces:ring.shareHidden')
    : held.quiet || held.meeting || held.paused ? t('surfaces:ring.sharePaused') : null;
  const unless = (id: 'motion_generation' | 'motion_capture') => (plugins.includes(id) ? {} : { off: offReason(id), offRuns: true, to: switchRoute(id) });
  const items: (CmdItem | false)[] = [
    (!s || plugins.includes('dance')) && { id: 'goMmd', label: t('common:nav.dance'), icon: 'radio', desc: t('surfaces:ring.goMmdDesc'), to: { page: 'character', pane: 'mmd' } },
    { id: 'goGenerate', label: t('surfaces:ring.goGenerate'), icon: 'bolt', desc: t('surfaces:ring.goGenerateDesc'), to: { page: 'character', pane: 'motion', view: 'generate' }, ...unless('motion_generation') },
    { id: 'goMocap', label: t('surfaces:ring.goMocap'), icon: 'eye', desc: t('surfaces:ring.goMocapDesc'), to: { page: 'character', pane: 'mmd', view: 'mocap' }, ...unless('motion_capture') },
    plugins.includes('card_game') && { id: 'playCards', label: t('surfaces:ring.goPlay'), icon: 'star', desc: t('surfaces:ring.goPlayDesc') },
    (developer || plugins.includes('screen_live')) && { id: 'collaborate', label: t('surfaces:ring.collaborate'), icon: 'look', desc: t('surfaces:ring.shareHint'), ...(off && { off }) },
    developer && { id: 'setupShare', label: t('surfaces:ring.setupShare'), icon: 'tune', to: switchRoute('screen_live') },
    { id: 'goFeatures', label: t('surfaces:ring.moreFeatures'), icon: 'hand', desc: t('surfaces:ring.moreFeaturesDesc'), to: { page: 'features' } },
  ];
  return items.filter((i) => i !== false);
}

export function liveLabel(live: NonNullable<DesktopState['live']>): string {
  const t = i18next.t;
  const phase = live.phase === 'starting' || live.phase === 'paused' ? live.phase
    : live.phase === 'failed' || live.capture_error ? 'error'
    : live.phase === 'idle' || live.phase === 'stopped' ? 'waiting' : live.phase;
  return [t(`surfaces:live.${live.scope}`), t(`surfaces:live.${phase}`)].join(' │ ');
}

export function quietItems(s: DesktopState | null): CmdItem[] {
  const t = i18next.t;
  const now = Date.now();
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

/** 展示's level; 调整半身 also sizes and places her box. */
export function viewItems(s: DesktopState | null): CmdItem[] {
  const t = i18next.t;
  return [
    { id: 'framing', label: t('surfaces:ring.framing'), icon: 'user', on: s?.framing === 'bust' },
    s?.framing === 'bust' ? { id: 'adjustCamera', label: t('surfaces:ring.adjustBust'), icon: 'grid', desc: t('surfaces:ring.adjustBustDesc') }
      : { id: 'adjustCamera', label: t('surfaces:ring.adjustCamera'), icon: 'grid' },
    { id: 'photo', label: t('surfaces:photo.title'), icon: 'eye', desc: t('surfaces:ring.photoDesc'), ...(s?.capture === false && { off: t('surfaces:shared.noCapture') }) },
  ];
}

/** 位置与大小's level, 全身's only. */
export function placeItems(s: DesktopState | null): CmdItem[] {
  const t = i18next.t;
  return [
    { id: 'resize', label: t('surfaces:ring.resize'), icon: 'tune', desc: t('surfaces:ring.resizeDesc') },
    { id: 'home', label: t('surfaces:ring.home'), icon: 'loc', desc: t('surfaces:ring.homeDesc') },
    { id: 'roam', label: t('surfaces:ring.roam'), icon: 'sync', desc: t(s?.freeRoam ? 'surfaces:ring.roamOn' : 'surfaces:ring.roamOff'), on: s?.freeRoam === true },
  ];
}

/** 动作's level: 舞蹈 and 播放歌单 (off while her setlist holds no dance she has) while 舞蹈 is on, and 姿态. */
export function actionItems(s: DesktopState | null, setlist: readonly string[], actions: readonly AvatarAction[]): CmdItem[] {
  const t = i18next.t;
  const dances: CmdItem[] = [
    { id: 'dances', label: t('surfaces:ring.dances'), icon: 'play', deeper: true },
    { id: 'playlist', label: t('surfaces:ring.playlist'), icon: 'radio', desc: t('surfaces:ring.playlistDesc'), start: 0, ...(setlistDances(setlist, actions).length === 0 && { off: t('surfaces:ring.emptySetlist') }) },
  ];
  return [
    ...(!s || s.plugins.includes('dance') ? dances : []),
    { id: 'poses', label: t('surfaces:ring.poses'), icon: 'pin', ...(s?.poses ? { deeper: true } : { off: t('surfaces:ring.noPoses') }) },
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

/** 舞蹈's level: her setlist's dances in its order, each once, then her other `mmd_` dances, a shorter list leaving holes; 打开 MMD
 *  页 at 08. */
export function danceItems(s: DesktopState | null, setlist: readonly string[], actions: readonly AvatarAction[]): (CmdItem | null)[] {
  const t = i18next.t;
  const listed = new Map(setlistDances(setlist, actions).reverse().map((d) => [d.a.id, d.start]));
  const inList = setlistDances(setlist, actions).filter((d) => listed.get(d.a.id) === d.start).map((d) => d.a);
  const dances = [...inList, ...actions.filter((a) => a.id.startsWith('mmd_') && playable(a) && !listed.has(a.id))];
  return [
    ...Array.from({ length: DANCES }, (_, i): CmdItem | null => {
      const a = dances[i];
      if (!a) return null;
      const start = listed.get(a.id);
      return { id: 'dance', label: a.label, icon: 'play', desc: a.durationS != null ? formatElapsed(a.durationS * 1000) : '', on: s?.playing === a.id, ...(start === undefined ? { play: a.id } : { start }) };
    }),
    { id: 'goMmd', label: t('surfaces:ring.goMmd'), icon: 'ext', desc: t('surfaces:ring.goMmdDesc'), to: { page: 'character', pane: 'mmd' } },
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
  const pending = asObject(asObject(presence)?.pending);
  return (live?.on && live.pending ? 1 : 0) + count(pending, 'questions') + count(pending, 'approvals') + count(pending, 'results');
}
