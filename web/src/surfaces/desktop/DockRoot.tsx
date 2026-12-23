import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type DesktopState } from '../../bridge';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { navRoute } from '../../shell/nav';
import { OptionStack, type OptionStackItem } from '../../ui/game/OptionStack';
import { useContentSize } from './hooks/useContentSize';
import { useDeskPage } from './hooks/useDeskPage';
import { useDesktopState } from './hooks/useDesktopState';
import { useMountedLog } from './hooks/useMountedLog';
import { usePresence } from './hooks/usePresence';
import { useRegions } from './hooks/useRegions';
import { reasonOrOff } from './reason';
import { readPresence } from './tags/presence';
import styles from './DockRoot.module.css';

/** A press of 说话 released sooner than this, in ms, starts a recording that the next click sends. */
const TAP_MS = 200;

/** What the buttons read of the desktop state. */
const dockState = (s: DesktopState | null) =>
  s && { dock: s.dock, live: s.live, voice: s.pips.voice, plugins: s.plugins, showHoverHints: s.showHoverHints, hidden: s.hidden, quietUntil: s.quietUntil };

/** The rows of the left column when the buttons flank her (`dock.side` `split`); the others go right. */
const LEFT_ROWS = ['quickInput', 'talk'];

/**
 * `stack.html#/dock`, her hover buttons beside her chest: 快速输入, 说话, 给她看.
 * Native opens and closes them (`desktop.onState` `dock`) and places the panel; a pick closes them, but 说话, which holds
 * them while it records: held down it records until the release, a short press records until the next click.
 * Split, the panel spans her: the page reports one column's size, draws 快速输入 and 说话 at its left end and the others at its
 * right end, and leaves the middle, over her, without a region.
 */
export function DockRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  useDeskPage();

  const state = useDesktopState(dockState);
  const { offline } = readPresence(usePresence());
  /** 说话's recording: `hold` ends at the release, `tap` at the next click. */
  const [talk, setTalk] = useState<'hold' | 'tap' | null>(null);
  /** The recording goes to the shared panel as a draft. */
  const toPanel = useRef(false);
  /** When the pointer went down on 说话; null once its click was taken. */
  const pressed = useRef<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  useRegions(rootRef);
  useContentSize(rootRef);
  useMountedLog('dock');

  const bridge = getBridge();
  const act = (name: 'quickInput' | 'look' | 'talk' | 'collaborate', arg?: string) =>
    void bridge.desktop.action(name, arg).catch((e: unknown) => {
      if (name === 'talk') setTalk(null);
      bridge.desktop.notice(t('dock.actionFailed', { reason: reasonOrOff(e) }));
    });
  const recording = !!state?.dock.talking;
  const previous = useRef(recording);
  useEffect(() => {
    // A destination change applies on the next press. Only the recording owner can end this one.
    if (previous.current && !recording) setTalk(null);
    previous.current = recording;
  }, [recording]);
  const live = state?.live?.on ? state.live : null;
  const start = (mode: 'hold' | 'tap') => {
    toPanel.current = !!live?.voice;
    setTalk(mode);
    act('talk', 'start');
  };
  const stop = () => {
    setTalk(null);
    act('talk', 'stop');
  };

  const onPressStart = (id: string) => {
    if (id !== 'talk') return;
    pressed.current = performance.now();
    if (talk === 'tap') stop();
    else if (!talk) start('hold');
  };
  const onPressEnd = (id: string, end: 'up' | 'cancel') => {
    if (id !== 'talk' || pressed.current === null) return;
    if (end === 'cancel') {
      // No click follows a cancelled press, so pick() has nothing to swallow.
      pressed.current = null;
      if (talk) stop();
    } else if (talk === 'hold') {
      if (performance.now() - pressed.current < TAP_MS) setTalk('tap');
      else stop();
    }
  };
  const pick = (id: string) => {
    if (id === 'quickInput' || id === 'look') act(id);
    else if (id === 'focus') act('collaborate', 'focus');
    // A click the pointer made was handled at its press; Enter or Space toggles.
    else if (pressed.current !== null) pressed.current = null;
    else if (talk) stop();
    else start('tap');
  };
  const canLook = !!state?.plugins.includes('screen_reading');
  // 说话 greyed for the microphone and 屏幕识读 greyed for its plug-in open their setting rows.
  const pickOff = (id: string) => {
    if (offline || !state) return;
    if (id === 'talk' && state.voice === 'denied') bridge.window.openMain(navRoute({ page: 'settings', group: 'privacy', item: 'microphone' }));
    else if (id === 'look' && !canLook) bridge.window.openMain(navRoute({ page: 'settings', group: 'perm', item: 'plugins.screen_reading' }));
  };

  const away = offline ? t('dock.agentdOff') : undefined;
  const voice: OptionStackItem = talk ? {
    id: 'talk', icon: 'icon_profile_voice', live: true,
    label: t(toPanel.current ? (talk === 'hold' ? 'dock.talkHoldDraft' : 'dock.talkTapDraft') : talk === 'hold' ? 'dock.talkHold' : 'dock.talkTap'),
  } : {
    id: 'talk', icon: 'icon_profile_voice', live: false,
    label: t(!live ? 'dock.holdToTalk' : live.voice ? 'dock.collabVoice' : 'dock.chatVoice'),
    off: away ?? (state?.voice === 'denied' ? t('dock.micDenied') : state?.voice === 'off' ? t('dock.voiceOff') : undefined),
  };
  // While she records only 说话 is left.
  const items: OptionStackItem[] = talk ? [voice] : [
    { id: 'quickInput', label: t('dock.say'), icon: 'sns_icon_chat', off: away },
    voice,
    live ? { id: 'focus', label: t('dock.openPanel'), icon: 'icon_settings_video', off: away }
      : { id: 'look', label: t('dock.lookScreen'), icon: 'icon_settings_video', off: away ?? (canLook ? undefined : t('dock.lookOff')) },
  ];

  const dock = state?.dock;
  const open = (!!dock?.open && state?.showHoverHints !== false && !state?.hidden) || !!talk;
  // Closed, the column stays up until its rows have left.
  const [up, setUp] = useState(open);
  if (open && !up) setUp(true);
  const quietUntil = state?.quietUntil ?? 0;
  const note = quietUntil > Date.now() && !talk ? t('dock.quietUntil', { time: formatClock(quietUntil) }) : undefined;
  const column = (rows: OptionStackItem[], side: 'left' | 'right', withNote: boolean) =>
    rows.length > 0 && (
      <div key={side} className={styles.column} data-region="" data-col={side}>
        <OptionStack
          items={rows}
          side={side}
          compact={dock?.compact && !live}
          note={withNote ? note : undefined}
          onPick={pick}
          onPickOff={pickOff}
          onPressStart={onPressStart}
          onPressEnd={onPressEnd}
          leaving={!open}
          onLeft={() => setUp(false)}
        />
      </div>
    );
  return (
    <div ref={rootRef} className={styles.root} data-surface-root="dock" data-side={dock?.side}>
      {up && (
        <div className={styles.cols} role="group" aria-label={t('dock.label')} data-split={dock?.side === 'split' || undefined}>
          {dock?.side === 'split'
            ? [column(items.filter((it) => LEFT_ROWS.includes(it.id)), 'left', false), column(items.filter((it) => !LEFT_ROWS.includes(it.id)), 'right', true)]
            : column(items, dock?.side === 'left' ? 'left' : 'right', true)}
        </div>
      )}
    </div>
  );
}
