import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type AvatarAction, type DesktopState, type MmdEntry } from '../../../../bridge';
import { commandKey } from '../../../../bridge/platformText';
import { GameWheel, type WheelPress } from '../../../../ui/game/GameWheel';
import { actionItems, danceItems, giftOff, liveLabel, placeItems, playItems, poseItems, quietItems, viewItems, wheelItems, type CmdItem, type CmdLevel } from '../actions';
import { QuietCustom } from './QuietCustom';
import { runCmdAction, type RunItem } from './run';
import { WHEEL_BOX } from '../../../../../../protocol/ui-bridge/desktop.mts';
import styles from './RingSlot.module.css';

/** The pick out, which outlives the open, and the mount, that sent it: no wheel takes another until it has answered. */
let out: Promise<void> | null = null;

/** The number and name of the slot that opened each level, for the level's centre; 姿态's number depends on what stands before it. */
const OPENED_BY = {
  play: ['08', 'surfaces:ring.play'], quiet: ['02', 'surfaces:ring.quiet'], view: ['03', 'surfaces:ring.view'], place: ['05', 'surfaces:ring.place'],
  actions: ['01', 'common:nav.motions'], dances: ['01', 'surfaces:ring.dances'], poses: [null, 'surfaces:ring.poses'],
} as const satisfies Record<CmdLevel, unknown>;

/** ⌘ held, Ctrl on Windows (where ⌘ is the Windows key): the key help line under the wheel shows. */
function useCommandHeld(): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    const { key, down } = commandKey();
    const on = (e: KeyboardEvent) => setHeld(down(e) || e.key === key);
    const off = (e: KeyboardEvent) => setHeld(e.key === key ? false : down(e));
    const clear = () => setHeld(false);
    window.addEventListener('keydown', on);
    window.addEventListener('keyup', off);
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('keydown', on);
      window.removeEventListener('keyup', off);
      window.removeEventListener('blur', clear);
    };
  }, []);
  return held;
}

/** Her wheel, centred where she was right-clicked. A `deeper` item opens its level in place, 自定义时长 its card in the wheel's
 *  place; any other closes the panel, and its receipt goes to her bubble. Mounted anew for each open. */
export function RingSlot({ state, at, close }: { state: DesktopState | null; at: { x: number; y: number } | undefined; close: () => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const bridge = getBridge();
  const [press, setPress] = useState<WheelPress | undefined>(undefined);
  const [level, setLevel] = useState<CmdLevel | null>(null);
  const [custom, setCustom] = useState(false);
  const [busy, setBusy] = useState(out !== null);
  const keys = useCommandHeld();
  /** A pick's answer closes only the open that sent it. */
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => void (open.current = false);
  }, []);
  // The card stays grey until the pick out, this open's or an earlier one's, has answered.
  useEffect(() => {
    if (!busy) return;
    let live = true;
    void Promise.resolve(out).then(() => live && setBusy(false));
    return () => {
      live = false;
    };
  }, [busy]);
  // Its own subscription: each forwarded move counts, not only the last command.
  useEffect(() => bridge.desktop.onCommand((c) => c.kind === 'ringPointer' && setPress(c)), [bridge]);

  // Each open reads her action list, the songs and the setlist again: a gift action she lacks greys 送礼物 with why, and the
  // songs and the setlist name 舞蹈's dances. Until it reads, 送礼物 stays open, 播放歌单 is off and 舞蹈 has no dances; a failed read greys 送礼物.
  const [actions, setActions] = useState<AvatarAction[] | 'unread' | null>(null);
  const [songs, setSongs] = useState<MmdEntry[]>([]);
  const [setlist, setSetlist] = useState<string[]>([]);
  const [resume, setResume] = useState<string | null>(null);
  const who = state?.character?.id ?? null;
  useEffect(() => {
    if (!bridge.capabilities.avatar) return;
    let live = true;
    bridge.avatar.actions().then((list) => live && setActions(list), () => live && setActions('unread'));
    void bridge.mmd.list().then((r) => live && r.ok && setSongs(who === null ? r.entries : r.entries.filter((e) => e.failed[who] === undefined)), () => {});
    // The setlist of the character the ring names; another one current by then is refused.
    const read = who === null ? Promise.resolve([]) : bridge.character.getPlaylist(who).then((list) => list.items, () => []);
    void read.then((items) => live && setSetlist(items));
    bridge.avatar.playlistState().then((s) => live && setResume(s.resume), () => {});
    return () => {
      live = false;
    };
  }, [bridge, who]);

  // 结束协作 does not wait on the pick out: the shell stops a share while its start still awaits consent.
  const go = (item: RunItem) => {
    const stop = item.id === 'stopShare';
    if (out && !stop) return;
    const done = runCmdAction(item, state).then(() => {
      if (!stop) out = null;
      if (open.current) close();
    });
    if (stop) return;
    setBusy(true);
    out = done;
  };
  const run = (item: CmdItem) => {
    if (out && item.id !== 'stopShare') return;
    if (item.deeper) setLevel(item.id as CmdLevel);
    else if (item.id === 'quietCustom') setCustom(true);
    else go(item as RunItem);
  };
  // The wheel the card replaced took the forwarded press; the wheel mounted again in its place must not take its release once more.
  const toWheel = () => {
    setPress(undefined);
    setCustom(false);
  };
  // 免打扰 turned on elsewhere: its level and card start nothing more, and 02 ends it on the first level.
  const on = state?.quiet === true;
  useEffect(() => {
    if (!on) return;
    setLevel((l) => (l === 'quiet' ? null : l));
    if (custom) toWheel();
  }, [on, custom]);

  const sharing = state?.live && (state.live.on || state.live.phase === 'starting') ? state.live : null;
  // A forwarded pointer move renders this again; the levels change only with what they are built from.
  const { items, center } = useMemo(() => {
    const names = Array.isArray(actions) ? actions : [];
    if (level === null)
      return {
        items: wheelItems(state, names, songs, actions === 'unread' ? t('ring.actionsUnread') : actions && giftOff(actions)),
        center: { en: 'AGENTIC COMPLEX', name: state?.character?.name ?? t('common:nav.operator'), desc: sharing ? liveLabel(sharing) : t('ring.standby') },
      };
    const motions = actionItems(state, setlist, resume, songs);
    const levels: Record<CmdLevel, (CmdItem | null)[]> = {
      play: playItems(state), quiet: quietItems(), view: viewItems(state), place: placeItems(state),
      poses: poseItems(state), dances: danceItems(state, setlist, songs), actions: motions,
    };
    const [en, name] = OPENED_BY[level];
    return { items: levels[level], center: { en: en ?? `0${motions.length}`, name: t(name), desc: '' } };
  }, [level, state, setlist, resume, songs, actions, sharing, t]);
  return (
    <div data-theme="dark" data-keys={keys || undefined} data-region={custom ? undefined : ''} className={styles.box} style={{ width: WHEEL_BOX, height: WHEEL_BOX }}>
      {custom ? (
        <QuietCustom busy={busy} onStart={(minutes) => go({ id: 'quietFor', label: t('ring.custom'), minutes })} onBack={toWheel} />
      ) : (
        <GameWheel
          items={items}
          center={center}
          origin={at}
          press={press}
          label={t('ring.label')}
          level={level ?? undefined}
          onRun={(_, i) => run(items[i]!)}
          onBack={level === null ? undefined : () => setLevel(level === 'poses' || level === 'dances' ? 'actions' : null)}
          onClose={close}
        />
      )}
    </div>
  );
}
