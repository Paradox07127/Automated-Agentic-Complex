import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type AvatarAction } from '../../../../bridge';
import type { WheelPress } from '../../../../ui/game/GameWheel';
import type { CommandSlotProps } from '../../types';
import { actionItems, danceItems, giftOff, poseItems, quietItems, viewItems, wheelItems, type CmdItem, type CmdLevel } from '../actions';
import { CommandRing, WHEEL_BOX } from './CommandRing';
import { QuietCustom } from './QuietCustom';
import { runCmdAction, type RunItem } from './run';
import styles from './RingSlot.module.css';

/** Her wheel, centred where she was right-clicked. 免打扰, 展示, 动作, 舞蹈 and 姿态 open their level in place, 自定义时长 its card in
 *  the wheel's place; any other chosen item closes the panel, and its receipt goes to her bubble. */
export function RingSlot({ state, command, close }: CommandSlotProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const bridge = getBridge();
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
  useEffect(() => {
    if (command?.kind !== 'open' || command.mode !== 'ring') return;
    setAt(command.at);
    setPress(undefined);
    setLevel(null);
    setCustom(false);
    setRound((r) => r + 1);
  }, [command]);
  // Its own subscription: each forwarded move counts, not only the last command.
  useEffect(
    () =>
      getBridge().desktop.onCommand((c) => {
        if (c.kind === 'ringPointer') setPress(c.phase === 'up' ? { phase: 'up', x: c.x, y: c.y, ms: c.ms } : { phase: 'move', x: c.x, y: c.y });
      }),
    [],
  );

  // Each open reads her action list and setlist again: a gift action she lacks greys 送礼物 with why, and the two name
  // 舞蹈's dances. Unread, 送礼物 stays open, 播放歌单 is off and 舞蹈 has no dances.
  const [actions, setActions] = useState<AvatarAction[] | null>(null);
  const [setlist, setSetlist] = useState<string[]>([]);
  const who = state?.character?.id ?? null;
  useEffect(() => {
    if (!bridge.capabilities.avatar) return;
    let live = true;
    bridge.avatar.actions().then(
      (list) => live && setActions(list),
      () => live && setActions(null),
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

  const go = (item: RunItem) =>
    void runCmdAction(item, { bridge, state, now: Date.now }).then((o) => {
      if (o.kind === 'receipt') bridge.desktop.notice(o.text);
      if (mounted.current) close();
    });
  const run = (item: CmdItem) => {
    if (item.id === 'quiet' || item.id === 'view' || item.id === 'actions' || item.id === 'dances' || item.id === 'poses') setLevel(item.id);
    else if (item.id === 'quietCustom') setCustom(true);
    else go({ ...item, id: item.id });
  };

  const names = actions ?? [];
  const items =
    level === 'quiet'
      ? quietItems(state, Date.now())
      : level === 'view'
        ? viewItems(state)
        : level === 'poses'
          ? poseItems(state)
          : level === 'dances'
            ? danceItems(state, setlist, names)
            : level === 'actions'
              ? actionItems(state, setlist, names, actions ? giftOff(actions) : null)
              : wheelItems(state, Date.now(), names);
  // A level's centre names the slot that opened it on the level above: 免打扰 is 03, 展示 06, 动作 07, 舞蹈 01 and 姿态 03.
  const center =
    level === null
      ? { en: 'AGENTIC COMPLEX', name: state?.character?.name ?? t('common:nav.operator'), desc: t('ring.standby') }
      : level === 'quiet'
        ? { en: '03', name: t('ring.quiet'), desc: '' }
        : level === 'view'
          ? { en: '06', name: t('ring.view'), desc: '' }
          : level === 'actions'
            ? { en: '07', name: t('common:nav.motions'), desc: '' }
            : level === 'dances'
              ? { en: '01', name: t('ring.dances'), desc: '' }
              : { en: '03', name: t('ring.poses'), desc: '' };
  return (
    <div data-slot="ring" className={styles.box} style={{ width: WHEEL_BOX, height: WHEEL_BOX }}>
      {custom ? (
        <QuietCustom onStart={(minutes) => go({ id: 'quietFor', label: t('ring.custom'), minutes })} onBack={() => setCustom(false)} />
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
