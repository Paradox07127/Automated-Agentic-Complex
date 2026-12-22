import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type AvatarAction } from '../../../../bridge';
import { useDevMode } from '../../../../shell/devMode';
import type { WheelPress } from '../../../../ui/game/GameWheel';
import type { CommandSlotProps } from '../../types';
import { actionItems, danceItems, giftOff, liveLabel, placeItems, playItems, poseItems, quietHeld, quietItems, viewItems, wheelItems, type CmdItem, type CmdLevel } from '../actions';
import { CommandRing } from './CommandRing';
import { QuietCustom } from './QuietCustom';
import { runCmdAction, type RunItem } from './run';
import { WHEEL_BOX } from '../../../../../../protocol/ui-bridge/desktop.mts';
import { pageQuery } from '../../../../ui/pageQuery';
import styles from './RingSlot.module.css';

/** The pick out, which outlives the open, and the mount, that sent it: no wheel takes another until it has answered. */
let out: Promise<void> | null = null;

/** The preview's `level=play`: the wheel opens on 玩法's level (no shell sends it). */
const demoLevel = (): CmdLevel | null => (!window.agenticComplex && pageQuery().get('level') === 'play' ? 'play' : null);

/** Her wheel, centred where she was right-clicked. 动作, 免打扰, 展示, 位置与大小, 玩法, 舞蹈 and 姿态 open their level in place,
 *  自定义时长 its card in the wheel's place; any other chosen item, 协作 too, closes the panel, and its receipt goes to her bubble. */
export function RingSlot({ state, command, close }: CommandSlotProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const bridge = getBridge();
  const developer = useDevMode();
  const [round, setRound] = useState(0);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Every open starts from the first level with nothing selected.
  const [at, setAt] = useState<{ x: number; y: number } | undefined>(undefined);
  const [press, setPress] = useState<WheelPress | undefined>(undefined);
  const [level, setLevel] = useState<CmdLevel | null>(null);
  const [custom, setCustom] = useState(false);
  // `opening` counts the opens: a pick's answer closes only the open that sent it.
  const opening = useRef(0);
  const [busy, setBusy] = useState(out !== null);
  useEffect(() => {
    if (command?.kind !== 'open' || command.mode !== 'ring') return;
    setAt(command.at);
    setPress(undefined);
    setLevel(demoLevel());
    setCustom(false);
    opening.current += 1;
    setRound((r) => r + 1);
  }, [command]);
  // The card stays grey until the pick out, this open's or an earlier one's, has answered.
  useEffect(() => {
    if (!busy) return;
    if (!out) return setBusy(false);
    let live = true;
    void out.then(() => live && setBusy(false));
    return () => {
      live = false;
    };
  }, [busy]);
  // Its own subscription: each forwarded move counts, not only the last command.
  useEffect(
    () =>
      getBridge().desktop.onCommand((c) => {
        if (c.kind === 'ringPointer') setPress(c.phase === 'up' ? { phase: 'up', x: c.x, y: c.y, ms: c.ms } : { phase: 'move', x: c.x, y: c.y });
      }),
    [],
  );

  // Each open reads her action list and setlist again: a gift action she lacks greys 送礼物 with why, and the two name
  // 舞蹈's dances. Until it reads, 送礼物 stays open, 播放歌单 is off and 舞蹈 has no dances; a failed read greys 送礼物.
  const [actions, setActions] = useState<AvatarAction[] | null>(null);
  const [unread, setUnread] = useState(false);
  const [setlist, setSetlist] = useState<string[]>([]);
  const who = state?.character?.id ?? null;
  useEffect(() => {
    if (!bridge.capabilities.avatar) return;
    let live = true;
    bridge.avatar.actions().then(
      (list) => {
        if (!live) return;
        setActions(list);
        setUnread(false);
      },
      () => {
        if (!live) return;
        setActions(null);
        setUnread(true);
      },
    );
    // The setlist of the character the ring names; another one current by then is refused.
    if (who === null) setSetlist([]);
    else
      bridge.character.getPlaylist(who).then(
        (list) => live && setSetlist(list.items),
        () => live && setSetlist([]),
      );
    return () => {
      live = false;
    };
  }, [bridge, round, who]);

  // 结束协作 does not wait on the pick out: the shell stops a share while its start still awaits consent.
  const go = (item: RunItem) => {
    const stop = item.id === 'stopShare';
    if (out && !stop) return;
    const mine = opening.current;
    const done = runCmdAction(item, { bridge, state, now: Date.now }).then((o) => {
      if (!stop) out = null;
      if (o.kind === 'receipt') bridge.desktop.notice(o.text);
      if (mounted.current && opening.current === mine) close();
    });
    if (stop) return;
    setBusy(true);
    out = done;
  };
  const run = (item: CmdItem) => {
    if (out && item.id !== 'stopShare') return;
    if (item.id === 'quiet' || item.id === 'view' || item.id === 'place' || item.id === 'actions' || item.id === 'dances' || item.id === 'poses' || item.id === 'play') setLevel(item.id);
    else if (item.id === 'quietCustom') setCustom(true);
    else go({ ...item, id: item.id });
  };
  // The wheel the card replaced took the forwarded press; the wheel mounted again in its place must not take its release once more.
  const toWheel = () => {
    setPress(undefined);
    setCustom(false);
  };
  // Quiet, 开会 or the pause turned on elsewhere: 免打扰's level and its card start nothing more, and 02 ends it on the first level.
  const held = quietHeld(state, Date.now());
  const on = held.quiet || held.meeting || held.paused;
  useEffect(() => {
    if (!on) return;
    setLevel((l) => (l === 'quiet' ? null : l));
    if (!custom) return;
    setPress(undefined);
    setCustom(false);
  }, [on, custom]);

  const choosing = developer && !state?.live?.on && state?.live?.phase !== 'starting';
  // A forwarded pointer move renders this again; the levels change only with what they are built from.
  const items = useMemo(() => {
    const names = actions ?? [];
    return level === 'play' ? playItems(state, choosing)
    : level === 'quiet'
      ? quietItems(state, Date.now())
      : level === 'view'
        ? viewItems(state)
        : level === 'place'
          ? placeItems(state)
          : level === 'poses'
          ? poseItems(state)
          : level === 'dances'
            ? danceItems(state, setlist, names)
            : level === 'actions'
              ? actionItems(state, setlist, names)
              : wheelItems(state, Date.now(), names, choosing, actions ? giftOff(actions) : unread ? t('ring.actionsUnread') : null);
  }, [level, state, setlist, actions, unread, choosing, t]);
  // A level's centre names the slot that opened it on the level above: 动作 is 01, 免打扰 02, 展示 03, 位置与大小 05, 玩法 08, 舞蹈 01
  // and 姿态 its place in 动作's level, which drops 舞蹈 and 播放歌单 while 舞蹈 is off.
  const center = useMemo(() =>
    level === null
      ? { en: 'AGENTIC COMPLEX', name: state?.character?.name ?? t('common:nav.operator'), desc: state?.live && (state.live.on || state.live.phase === 'starting')
          ? liveLabel(state.live) : t('ring.standby') }
      : level === 'play' ? { en: '08', name: t('ring.play'), desc: '' }
      : level === 'quiet'
        ? { en: '02', name: t('ring.quiet'), desc: '' }
        : level === 'view'
          ? { en: '03', name: t('ring.view'), desc: '' }
          : level === 'place'
            ? { en: '05', name: t('ring.place'), desc: '' }
            : level === 'actions'
            ? { en: '01', name: t('common:nav.motions'), desc: '' }
            : level === 'dances'
              ? { en: '01', name: t('ring.dances'), desc: '' }
              : { en: String(actionItems(state, setlist, actions ?? []).findIndex((i) => i.id === 'poses') + 1).padStart(2, '0'), name: t('ring.poses'), desc: '' },
  [level, state, setlist, actions, t]);
  return (
    <div data-slot="ring" className={styles.box} style={{ width: WHEEL_BOX, height: WHEEL_BOX }}>
      {custom ? (
        <QuietCustom busy={busy} onStart={(minutes) => go({ id: 'quietFor', label: t('ring.custom'), minutes })} onBack={toWheel} />
      ) : (
        <CommandRing
          key={round}
          items={items}
          center={center}
          level={level ?? undefined}
          at={at}
          press={press}
          onRun={run}
          onBack={level === null ? undefined : () => setLevel(level === 'poses' || level === 'dances' ? 'actions' : null)}
          onClose={close}
        />
      )}
    </div>
  );
}
