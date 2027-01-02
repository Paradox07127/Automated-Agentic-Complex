import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type AvatarAction, type DesktopState, type MmdEntry } from '../../../../bridge';
import { commandKey } from '../../../../bridge/platformText';
import { renderedCharacter, useRuntimeSnapshot } from '../../../../data/runtimeSnapshot';
import { GameWheel, type WheelPress } from '../../../../ui/game/GameWheel';
import { useCharacterList } from '../../hooks/useActiveCharacter';
import { actionItems, currentFraming, danceItems, framingItems, giftOff, liveLabel, playItems, poseItems, quietItems, switchItems, viewItems, wheelItems, type CmdItem, type CmdLevel } from '../actions';
import { GiftPicker, useGifts } from './GiftPicker';
import { QuietCustom } from './QuietCustom';
import { runCmdAction, type RunItem } from './run';
import type { DancesState } from '../../../../../../protocol/ui-bridge/dances.mts';
import { WHEEL_BOX } from '../../../../../../protocol/ui-bridge/desktop.mts';
import { useFigures } from '../../../../features/character/figures';
import { MotionFigure } from '../../../../features/character/MotionFigure';
import styles from './RingSlot.module.css';

/** The side of a motion's figure in its slot. */
const FIGURE = 44;

/** The pick out, which outlives the open, and the mount, that sent it: no wheel takes another until it has answered. */
let out: Promise<void> | null = null;

/** The number and name of the slot that opened each level, for the level's centre; 姿态's number depends on what stands before it. */
const OPENED_BY = {
  play: ['08', 'common:nav.features'], quiet: ['02', 'surfaces:ring.quiet'], view: ['05', 'surfaces:ring.view'],
  framing: ['03', 'settingsItems:items.framing'], switch: ['07', 'surfaces:ring.switch'],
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

/** Her wheel, centred where she was right-clicked. A `deeper` item opens its level in place, 自定义时长 and 送礼物 their card in
 *  the wheel's place; any other closes the panel, and its receipt goes to her bubble. Mounted anew for each open. */
export function RingSlot({ state, at, close }: { state: DesktopState | null; at: { x: number; y: number } | undefined; close: () => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins', 'settingsItems', 'character']);
  const bridge = getBridge();
  const [press, setPress] = useState<WheelPress | undefined>(undefined);
  const [level, setLevel] = useState<CmdLevel | null>(null);
  /** The card in the wheel's place, named as the slot that opens it. */
  const [card, setCard] = useState<'quietCustom' | 'gift' | null>(null);
  const gifts = useGifts();
  const [busy, setBusy] = useState(out !== null);
  const keys = useCommandHeld();
  const people = useCharacterList();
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

  const [actions, setActions] = useState<AvatarAction[] | 'unread' | null>(null);
  const who = state?.character?.id ?? null;
  const runtime = useRuntimeSnapshot();
  const rendered = renderedCharacter(runtime);
  const away = runtime !== null && rendered === null;
  useEffect(() => {
    setActions(null);
    if (!bridge.capabilities.avatar || rendered === null) return;
    let live = true;
    bridge.avatar.actions().then((list) => live && setActions(list), () => live && setActions('unread'));
    return () => { live = false; };
  }, [bridge, rendered]);

  const dance = state?.plugins.includes('dance') === true;
  const [songs, setSongs] = useState<MmdEntry[] | 'unread'>([]);
  /** Null: not read yet. */
  const [queue, setQueue] = useState<string[] | 'unread' | null>(null);
  const [resume, setResume] = useState<string | null>(null);
  useEffect(() => {
    setSongs([]);
    setQueue(null);
    setResume(null);
    if (!dance) {
      setLevel((l) => l === 'dances' ? 'actions' : l);
      return;
    }
    if (!bridge.capabilities.avatar) return;
    let live = true;
    const unread = (set: (v: 'unread') => void) => (e: unknown) => {
      if (!live) return;
      console.error('reading the dances failed', e);
      set('unread');
    };
    void bridge.mmd.list().then((r) => {
      if (!r.ok) throw r;
      if (live) setSongs(who === null ? r.entries : r.entries.filter((e) => e.failed[who] === undefined));
    }).catch(unread(setSongs));
    const saved = (s: DancesState) => {
      if (!live) return;
      setQueue(s.queue);
      setResume(s.resume);
    };
    const quit = bridge.dances.onChange(saved);
    void bridge.dances.get().then(saved, unread(setQueue));
    return () => {
      live = false;
      quit();
    };
  }, [bridge, who, dance]);

  // 结束协作 does not wait on the pick out: the shell stops a share while its start still awaits consent. A switch takes seconds,
  // so the wheel closes at once and the next one takes picks meanwhile.
  const switching = runtime?.character.switching === true;
  const go = (item: RunItem) => {
    const stop = item.id === 'stopShare';
    if (out && !stop) return;
    if (item.id === 'who') {
      void runCmdAction(item, state, switching);
      close();
      return;
    }
    const done = runCmdAction(item, state, switching).then(() => {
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
    else if (item.id === 'quietCustom' || (item.id === 'gift' && gifts !== null)) setCard(item.id);
    else go(item as RunItem);
  };
  // The wheel the card replaced took the forwarded press; the wheel mounted again in its place must not take its release once more.
  const toWheel = () => {
    setPress(undefined);
    setCard(null);
  };
  // 免打扰 turned on elsewhere: its level and card start nothing more, and 02 ends it on the first level.
  const on = state?.quiet === true;
  useEffect(() => {
    if (!on) return;
    setLevel((l) => (l === 'quiet' ? null : l));
    if (card === 'quietCustom') toWheel();
  }, [on, card]);

  const sharing = state?.live && (state.live.on || state.live.phase === 'starting') ? state.live : null;
  // A forwarded pointer move renders this again; the levels change only with what they are built from.
  const { items, center } = useMemo(() => {
    const names = Array.isArray(actions) ? actions : [];
    const dances = songs === 'unread' ? [] : songs;
    if (level === null)
      return {
        items: wheelItems(state, names, dances),
        center: { name: state?.character?.name ?? t('common:nav.operator'), desc: sharing ? liveLabel(sharing) : currentFraming(state) },
      };
    const levels = {
      play: playItems, quiet: quietItems, view: () => viewItems(state, away), poses: poseItems, framing: framingItems,
      switch: () => switchItems(state, people),
      // Whether a dance starts the queue or plays alone is known only with the queue.
      dances: () => danceItems(state, queue === 'unread' || queue === null ? [] : queue, queue === null ? [] : dances),
      actions: () => actionItems(state, queue ?? [], resume, songs, away || actions === 'unread' ? t('ring.actionsUnread') : actions && giftOff(actions), gifts !== null),
    };
    const [en, name] = OPENED_BY[level];
    return { items: levels[level](state), center: { en: en ?? `0${actionItems(state, [], null, [], null, false).findIndex((i) => i.id === 'poses') + 1}`, name: t(name), desc: '' } };
  }, [level, state, queue, resume, songs, actions, away, sharing, people, gifts, t]);
  /** Still read, the list comes as soon as it is there; the wheel stays until then. */
  const picking = card === 'gift' && gifts;
  const figures = useFigures(rendered ?? '');
  const held = state?.poses?.current;
  const shown = useMemo(() => items.map((item) => {
    const figure = figures[(item?.id === 'pose' ? item.pose : item?.id === 'poses' ? held : null) ?? ''];
    return item && figure ? { ...item, picture: <MotionFigure figure={figure} size={FIGURE} /> } : item;
  }), [items, figures, held]);
  return (
    <div data-theme="dark" data-keys={keys || undefined} data-region={card === 'quietCustom' || picking ? undefined : ''} className={styles.box} style={{ width: WHEEL_BOX, height: WHEEL_BOX }}>
      {card === 'quietCustom' ? (
        <QuietCustom busy={busy} onStart={(minutes) => go({ id: 'quietFor', label: t('ring.custom'), minutes })} onBack={toWheel} />
      ) : picking ? (
        <GiftPicker gifts={picking} busy={busy} onGive={(gift, name) => go({ id: 'gift', label: name, gift: gift.id })} onBack={toWheel} />
      ) : (
        <GameWheel
          items={shown}
          center={center}
          origin={at}
          press={press}
          label={t('ring.label')}
          level={level ?? undefined}
          onRun={(i) => run(items[i]!)}
          onBack={level === null ? undefined : () => setLevel(level === 'poses' || level === 'dances' ? 'actions' : null)}
          onClose={close}
        />
      )}
    </div>
  );
}
