// Her wheel's action table: 8 slots a level. 展示 and 动作 open their level in place, 动作's 姿态 the poses'; the rest run at once.
import type { AvatarAction, DesktopState } from '../../../bridge';
import { formatElapsed } from '../../../domain';
import i18next from '../../../i18n';
import type { NavTarget } from '../../../shell/nav';
import type { GameWheelItem } from '../../../ui/game/GameWheel';

export type CmdActionId =
  | 'goChat' | 'resize' | 'quiet' | 'quietEnd' | 'photo' | 'home' | 'view' | 'roam' | 'actions' | 'stop' | 'goCharacter'
  | 'dance' | 'poses' | 'gift' | 'pose' | 'framing' | 'adjustCamera';

/** The levels under the first, named as the slot that opens each. */
export type CmdLevel = Extract<CmdActionId, 'view' | 'actions' | 'poses'>;

export interface CmdItem extends GameWheelItem {
  id: CmdActionId;
  /** The main window page the item opens. */
  to?: NavTarget;
  /** A dance: its index in her saved setlist, from which the list plays. */
  start?: number;
  /** A pose: its row's action id, null for 自动. */
  pose?: string | null;
}

/** How many of her setlist's dances 动作's level holds. */
const DANCES = 6;
/** Her gift actions in order of preference, as the shell picks one (app/electron common/desktop-action.ts `GIFT_IDS`). */
const GIFT_IDS = ['receive_gift', 'library_interact_receive_gift', 'interact_receive_gift'];

/** Why 送礼物 cannot play with her action list, as the shell would refuse it; null when it can. */
export function giftOff(actions: readonly AvatarAction[]): string | null {
  const gift = GIFT_IDS.map((id) => actions.find((a) => a.id === id)).find((a) => a !== undefined);
  if (!gift || gift.missing) return gift?.missingReason || i18next.t('surfaces:ring.noGift');
  return null;
}

/** The wheel's 8 slots clockwise from the top; the toggles follow the desktop state, 拍照 is greyed while her renderer lists
 *  no `capture`, 展示 opens viewItems, and 动作 is 停止 while she plays, named from her `actions`. */
export function wheelItems(s: DesktopState | null, now = Date.now(), actions: readonly AvatarAction[] = []): CmdItem[] {
  const quiet = s?.quietUntil != null && s.quietUntil > now;
  const t = i18next.t;
  return [
    { id: 'goChat', label: t('surfaces:ring.goChat'), icon: 'file', desc: t('surfaces:ring.goChatDesc'), to: { page: 'chat' } },
    { id: 'resize', label: t('surfaces:ring.resize'), icon: 'tune', desc: t('surfaces:ring.resizeDesc') },
    quiet
      ? { id: 'quietEnd', label: t('surfaces:ring.quietEnd'), icon: 'moon', desc: t('surfaces:ring.quietEndDesc'), on: true }
      : { id: 'quiet', label: t('surfaces:ring.quiet'), icon: 'moon', desc: t('surfaces:ring.quietDesc') },
    { id: 'photo', label: t('surfaces:photo.title'), icon: 'eye', desc: t('surfaces:ring.photoDesc'), ...(s?.capture === false && { off: t('surfaces:shared.noCapture') }) },
    { id: 'home', label: t('surfaces:ring.home'), icon: 'loc', desc: t('surfaces:ring.homeDesc') },
    { id: 'view', label: t('surfaces:ring.view'), icon: 'look', deeper: true },
    s?.playing != null
      ? { id: 'stop', label: t('surfaces:ring.stop'), icon: 'stop', desc: actions.find((a) => a.id === s.playing)?.label ?? s.playing, on: true }
      : { id: 'actions', label: t('common:nav.motions'), icon: 'play', deeper: true },
    { id: 'goCharacter', label: t('surfaces:ring.goCharacter'), icon: 'user', desc: t('surfaces:ring.goCharacterDesc'), to: { page: 'character' } },
  ];
}

/** 展示's level: 半身 (on in bust), 调整镜头, and 自由活动 in full only. */
export function viewItems(s: DesktopState | null): CmdItem[] {
  const bust = s?.framing === 'bust';
  return [
    { id: 'framing', label: i18next.t('surfaces:ring.framing'), icon: 'user', on: bust },
    { id: 'adjustCamera', label: i18next.t('surfaces:ring.adjustCamera'), icon: 'grid' },
    ...(bust ? [] : [{ id: 'roam', label: i18next.t('surfaces:ring.roam'), icon: 'sync', desc: i18next.t(s?.freeRoam ? 'surfaces:ring.roamOn' : 'surfaces:ring.roamOff'), on: s?.freeRoam === true } satisfies CmdItem]),
  ];
}

/** 动作's level: the first 6 dances of her setlist in its order, the one playing marked, a shorter list leaving its slots
 *  empty; 姿态 at 07, greyed while her renderer has no poses, and 送礼物 at 08, greyed with `gift`, why it cannot play. */
export function actionItems(s: DesktopState | null, setlist: readonly string[], actions: readonly AvatarAction[], gift: string | null = null): (CmdItem | null)[] {
  // As her MMD page lists it: the `mmd_` ids she has, each keeping its place in the saved list.
  const dances = setlist
    .flatMap((id, start) => {
      const a = id.startsWith('mmd_') ? actions.find((x) => x.id === id) : undefined;
      return a ? [{ a, start }] : [];
    })
    .slice(0, DANCES);
  return [
    ...Array.from({ length: DANCES }, (_, i): CmdItem | null => {
      const d = dances[i];
      return d
        ? { id: 'dance', label: d.a.label, icon: 'play', desc: d.a.durationS != null ? formatElapsed(d.a.durationS * 1000) : '', start: d.start, on: s?.playing === d.a.id }
        : null;
    }),
    // The shell's reason for a renderer that lists no `poses` (app/electron camera/pose.ts `FAILURES.unsupported`).
    s?.poses ? { id: 'poses', label: i18next.t('surfaces:ring.poses'), icon: 'pin', deeper: true } : { id: 'poses', label: i18next.t('surfaces:ring.poses'), icon: 'pin', off: i18next.t('surfaces:ring.noPoses') },
    { id: 'gift', label: i18next.t('surfaces:ring.gift'), icon: 'redeem', desc: i18next.t('surfaces:ring.giftDesc'), ...(gift != null && { off: gift }) },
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
export function pendingCount(presence: unknown): number {
  const pending = (presence as { pending?: Record<string, unknown> } | null)?.pending;
  if (!pending || typeof pending !== 'object') return 0;
  let n = 0;
  for (const key of ['questions', 'approvals', 'results']) {
    const rows = pending[key];
    const more = pending[`${key}_more`];
    n += (Array.isArray(rows) ? rows.length : 0) + (typeof more === 'number' ? more : 0);
  }
  return n;
}
