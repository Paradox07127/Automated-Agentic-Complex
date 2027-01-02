// Her wheel's action table: 8 slots a level.
import { giftAction, watchedName, type DesktopFraming } from '../../../../../protocol/ui-bridge/desktop.mts';
import type { AvatarAction, CharacterEntry, DesktopState, MmdEntry } from '../../../bridge';
import { ellipsize, formatElapsed, nextMorning } from '../../../domain';
import { formatClock } from '../../../../../protocol/ui-bridge/time.mts';
import type { PluginId } from '../../../../../protocol/plugins/plugins.generated.mts';
import i18next from '../../../i18n';
import type { NavTarget } from '../../../shell/nav';
import type { GameWheelItem } from '../../../ui/game/GameWheel';

export type CmdActionId =
  | 'goChat' | 'quiet' | 'quietEnd' | 'hide' | 'show' | 'photo' | 'home' | 'view' | 'roam' | 'actions' | 'stop'
  | 'dances' | 'dance' | 'playlist' | 'goMmd' | 'goGenerate' | 'goMocap' | 'playCards' | 'water' | 'goFeatures' | 'play' | 'poses' | 'gift' | 'putOn' | 'pose'
  | 'framing' | 'frame' | 'switch' | 'who' | 'goCharacter' | 'goWindow' | 'adjustCamera' | 'quietFor' | 'quietCustom'
  | 'collaborate' | 'stopShare' | 'goWatch' | 'stopWatch';

/** The levels under the first, named as the slot that opens each. */
export type CmdLevel = Extract<CmdActionId, 'quiet' | 'view' | 'actions' | 'dances' | 'poses' | 'play' | 'framing' | 'switch'>;

export interface CmdItem extends GameWheelItem {
  id: CmdActionId;
  /** The main window page the item opens. */
  to?: NavTarget;
  /** A dance in 播放队列, from which the queue plays: its id. */
  start?: string;
  /** 继续播放队列: the queue goes on where its last show stopped. */
  resume?: true;
  /** A dance outside the queue: its action id, played on its own. */
  play?: string;
  /** A pose: its row's action id, null for 自动. */
  pose?: string | null;
  /** 展示方式's pick. */
  frame?: DesktopFraming;
  /** 切换角色's pick: her id. */
  who?: string;
  /** 送礼物's pick: its id; none is a gift and no more. */
  gift?: string;
  /** 免打扰's length in minutes; null is 到明早 7 点, Infinity until it is ended. */
  minutes?: number | null;
}

/** How many dances 舞蹈's level holds; 打开 MMD 页 takes its last slot. */
const DANCES = 7;
/** How many characters 切换角色's level holds; 打开角色页 takes its last slot. */
const PEOPLE = 7;

/** Why 送礼物 cannot play with her action list, as the shell would refuse it; null when it can. */
export function giftOff(actions: readonly AvatarAction[]): string | null {
  const gift = giftAction(actions);
  if (!gift || gift.missing) return gift?.missingReason || i18next.t('surfaces:ring.noGift');
  return null;
}

type Song = Pick<MmdEntry, 'id' | 'title' | 'durationS'>;

export function currentFraming(s: DesktopState | null): string {
  if (!s) return '';
  return i18next.t(`surfaces:ring.current.${s.framing ?? 'full'}`);
}

/** The wheel's 8 fixed slots clockwise from the top, the four on the axes the ones used most. `actions` and `songs` name what she plays;
 *  打开对话 leaves its slot empty while no chat kernel runs. */
export function wheelItems(s: DesktopState | null, actions: readonly AvatarAction[], songs: readonly Song[]): (CmdItem | null)[] {
  const t = i18next.t;
  return [
    s?.playing != null
      ? { id: 'stop', label: t('surfaces:ring.stop'), icon: 'stop', desc: songs.find((e) => e.id === s.playing)?.title ?? actions.find((a) => a.id === s.playing)?.label ?? s.playing, on: true }
      : { id: 'actions', label: t('common:nav.motions'), icon: 'motions', deeper: true },
    s?.quiet
      ? { id: 'quietEnd', label: t('surfaces:ring.quietEnd'), icon: 'moon', desc: t('surfaces:ring.quietEndDesc'), on: true }
      : { id: 'quiet', label: t('surfaces:ring.quiet'), icon: 'moon', deeper: true },
    s && { id: 'framing', label: t('settingsItems:items.framing'), icon: 'figure', desc: currentFraming(s), deeper: true },
    s?.hidden ? { id: 'show', label: t('surfaces:console.show'), icon: 'eye' }
      : { id: 'hide', label: t('surfaces:ring.hide'), icon: 'hidden', desc: t('surfaces:ring.hideDesc') },
    { id: 'view', label: t('surfaces:ring.view'), icon: 'tune', desc: t('surfaces:ring.viewDesc'), deeper: true },
    s?.plugins.includes('light_ai')
      ? { id: 'goChat', label: t('surfaces:ring.goChat'), icon: 'g-chat', desc: t('surfaces:ring.goChatDesc'), to: { page: 'chat' } }
      : null,
    { id: 'switch', label: t('surfaces:ring.switch'), icon: 'swap', desc: t('surfaces:ring.switchDesc'), deeper: true },
    s?.live?.on || s?.live?.phase === 'starting'
      ? { id: 'stopShare', label: t('surfaces:ring.stopShare'), icon: 'stop', desc: liveLabel(s.live), on: true }
      : { id: 'play', label: t('common:nav.features'), icon: 'component', deeper: true },
  ];
}

/** 展示方式's level, the one she has marked. */
export function framingItems(s: DesktopState | null): CmdItem[] {
  const t = i18next.t;
  const now = s?.framing ?? 'full';
  return [
    { id: 'frame', frame: 'full', label: t('settingsItems:options.framing.full'), icon: 'figure', desc: t('surfaces:ring.fullDesc'), on: now === 'full' },
    { id: 'frame', frame: 'bust', label: t('settingsItems:options.framing.bust'), icon: 'user', desc: t('surfaces:ring.bustDesc'), on: now === 'bust' },
    { id: 'frame', frame: 'window', label: t('settingsItems:items.bust_window'), icon: 'bustWindow', desc: t('surfaces:ring.windowDesc'), on: now === 'window' },
  ];
}

/** 切换角色's level: the current character, those who were out last, then the list's order. */
export function switchItems(s: DesktopState | null, list: readonly CharacterEntry[]): CmdItem[] {
  const t = i18next.t;
  const current = s?.character?.id;
  const order = [current, ...(s?.recent ?? [])];
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  return [
    ...(s?.characters ?? []).toSorted((a, b) => rank(a.id) - rank(b.id)).slice(0, PEOPLE)
      .map(({ id, name }): CmdItem => ({ id: 'who', who: id, target: id, label: name, icon: 'user', head: list.find((c) => c.id === id)?.head ?? null, on: id === current })),
    { id: 'goCharacter', label: t('surfaces:ring.goCharacter'), icon: 'character', desc: t('surfaces:ring.goCharacterDesc'), to: { page: 'character' } },
  ];
}

/** 功能's level: what is on, then 更多功能. */
export function playItems(s: DesktopState | null): CmdItem[] {
  const on = (id: PluginId) => s?.plugins.includes(id) ?? false;
  const t = i18next.t;
  const off = s?.hidden ? t('surfaces:ring.shareHidden') : null;
  const items: (CmdItem | false)[] = [
    on('motion_generation') && { id: 'goGenerate', label: t('surfaces:ring.goGenerate'), icon: 'motion-new', desc: t('surfaces:ring.goGenerateDesc'), to: { page: 'character', pane: 'generate' } },
    on('motion_capture') && { id: 'goMocap', label: t('surfaces:ring.goMocap'), icon: 'mocap', desc: t('surfaces:ring.goMocapDesc'), to: { page: 'character', pane: 'mocap' } },
    on('card_game') && { id: 'playCards', label: t('surfaces:ring.goPlay'), icon: 'cards', desc: t('surfaces:ring.goPlayDesc') },
    on('water_play') && { id: 'water', label: t('surfaces:ring.water'), icon: 'drone', desc: t('surfaces:ring.waterDesc'), ...(off && { off }) },
    on('screen_live') && { id: 'collaborate', label: t('surfaces:ring.collaborate'), icon: 'together', desc: t('surfaces:ring.shareHint'), ...(off && { off }) },
    on('watch_together') && (s?.watch?.watch
      ? { id: 'stopWatch', label: t('surfaces:ring.stopWatch'), icon: 'stop', desc: ellipsize(watchedName(s.watch.watch.window), 32), on: true }
      : { id: 'goWatch', label: t('plugins:watch_together'), icon: 'watch', desc: t('surfaces:ring.goWatchDesc'), to: { page: 'features', item: 'watchWindow' } }),
    { id: 'goFeatures', label: t('surfaces:ring.moreFeatures'), icon: 'component', desc: t('surfaces:ring.moreFeaturesDesc'), to: { page: 'features' } },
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

export function quietItems(): CmdItem[] {
  const t = i18next.t;
  const now = Date.now();
  const until = (at: number) => t('surfaces:ring.until', { time: formatClock(at) });
  const HOUR = 60 * 60_000;
  return [
    { id: 'quietFor', label: t('surfaces:ring.halfHour'), icon: 'moon', minutes: 30, desc: until(now + HOUR / 2) },
    { id: 'quietFor', label: t('surfaces:ring.hour'), icon: 'moon', minutes: 60, desc: until(now + HOUR) },
    { id: 'quietFor', label: t('surfaces:ring.morning'), icon: 'moonz', minutes: null, desc: until(nextMorning(now)) },
    { id: 'quietCustom', label: t('surfaces:ring.custom'), icon: 'timer' },
    { id: 'quietFor', label: t('surfaces:ring.untilEnded'), icon: 'bell', minutes: Infinity, desc: t('surfaces:ring.untilEndedDesc') },
  ];
}

/** The first item opens the one panel of that view: camera, size and height. */
export function viewItems(s: DesktopState | null, away = false): CmdItem[] {
  const t = i18next.t;
  const cameraOff = s?.hidden ? t('surfaces:ring.shareHidden') : away ? t('appMain:shared.notLinked') : null;
  const home: CmdItem = { id: 'home', label: t('surfaces:ring.home'), icon: 'loc', desc: t('surfaces:ring.homeDesc') };
  const photo: CmdItem = { id: 'photo', label: t('surfaces:photo.title'), icon: 'camera', desc: t('surfaces:ring.photoDesc'), ...(s?.capture === false && { off: t('surfaces:shared.noCapture') }) };
  if (s?.framing === 'bust' || s?.framing === 'window') return [
    { id: 'adjustCamera', label: t('surfaces:ring.adjustBust'), icon: 'tune', desc: t('surfaces:ring.adjustBustDesc'), ...(cameraOff && { off: cameraOff }) },
    home,
    photo,
    ...(s.framing === 'window' ? [{ id: 'goWindow', label: t('surfaces:ring.goWindow'), icon: 'settings', desc: t('surfaces:ring.goWindowDesc'), to: { page: 'settings', group: 'render', item: 'rnd.bustWindow' } } satisfies CmdItem] : []),
  ];
  return [
    { id: 'adjustCamera', label: t('surfaces:ring.adjustFull'), icon: 'tune', desc: t('surfaces:ring.adjustFullDesc'), ...(cameraOff && { off: cameraOff }) },
    home,
    { id: 'roam', label: t('surfaces:ring.roam'), icon: 'roam', desc: t(s?.freeRoam ? 'surfaces:ring.roamOn' : 'surfaces:ring.roamOff'), on: s?.freeRoam === true },
    photo,
  ];
}

/** `giftWhy` is why 送礼物 cannot play, `picks` whether it opens the list of gifts; `unread` is a list whose read failed. */
export function actionItems(s: DesktopState | null, queue: readonly string[] | 'unread', resume: string | null, songs: readonly Song[] | 'unread', giftWhy: string | null, picks: boolean): CmdItem[] {
  const t = i18next.t;
  const gift: CmdItem = { id: 'gift', label: t('surfaces:ring.gift'), icon: 'redeem', desc: t(picks ? 'surfaces:ring.giftPick' : 'surfaces:ring.giftDesc'), ...(giftWhy != null && { off: giftWhy }) };
  const poses: CmdItem = { id: 'poses', label: t('surfaces:ring.poses'), icon: 'figure', ...(s?.poses ? { deeper: true } : { off: t('surfaces:ring.noPoses') }) };
  const putOn: CmdItem[] = s?.garments && s.plugins.includes('garment_pull') ? [{ id: 'putOn', label: t('surfaces:ring.putOn'), icon: 'outfit', desc: t('surfaces:ring.putOnDesc') }] : [];
  if (s && !s.plugins.includes('dance')) return [poses, gift, ...putOn];
  const unread = { off: t('surfaces:ring.actionsUnread') };
  const dances: CmdItem = { id: 'dances', label: t('surfaces:ring.dances'), icon: 'dance', ...(songs === 'unread' ? unread : { deeper: true }) };
  const playlist = { id: 'playlist', label: t('surfaces:ring.playlist'), icon: 'radio', desc: t('surfaces:ring.playlistDesc') } satisfies CmdItem;
  if (songs === 'unread' || queue === 'unread') return [dances, { ...playlist, ...unread }, poses, gift, ...putOn];
  const available = new Set(songs.map((e) => e.id));
  const listed = queue.filter((id) => available.has(id));
  const left = resume === null ? -1 : listed.indexOf(resume);
  return [
    dances,
    left < 0
      ? { ...playlist, ...(listed.length === 0 && { off: t('surfaces:ring.emptyQueue') }) }
      : { id: 'playlist', label: t('surfaces:ring.playlistGoOn'), icon: 'radio', desc: t('surfaces:ring.playlistGoOnDesc', { n: left + 1 }), resume: true },
    poses,
    gift,
    ...putOn,
  ];
}

/** The queue's dances, then the others in library order. */
export function danceItems(s: DesktopState | null, queue: readonly string[], songs: readonly Song[]): (CmdItem | null)[] {
  const t = i18next.t;
  const byId = new Map(songs.map((song) => [song.id, song]));
  const queued = queue.flatMap((id) => byId.get(id) ?? []), picks = [...queued, ...songs.filter((song) => !queue.includes(song.id))];
  return [
    ...Array.from({ length: DANCES }, (_, i): CmdItem | null => {
      const song = picks[i];
      if (!song) return null;
      return { id: 'dance', target: song.id, label: song.title, icon: 'play', desc: formatElapsed(song.durationS * 1000), on: s?.playing === song.id, ...(i < queued.length ? { start: song.id } : { play: song.id }) };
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
      target: p.id,
      on: p.id !== null && p.id === poses.current,
      ...(p.reason !== null && { off: p.reason }),
    })),
  ];
}

