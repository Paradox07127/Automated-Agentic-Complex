import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type DesktopState } from '../../bridge';
import type { PressPhase } from '../../../../protocol/ui-bridge/desktop.mts';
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
import styles from './DockRoot.module.css';

/** What the buttons read of the desktop state. */
const dockState = (s: DesktopState | null) =>
  s && { dock: s.dock, live: s.live, voice: s.pips.voice, plugins: s.plugins, showHoverHints: s.showHoverHints, hidden: s.hidden, quiet: s.quiet, quietUntil: s.quietUntil };

/** The rows of the left column when the buttons flank her (`dock.side` `split`); the others go right. */
const LEFT_ROWS = ['quickInput', 'talk'];

/** `stack.html#/dock`, her hover buttons, which native opens, closes and places. Split, the panel spans her and its middle has no region. */
export function DockRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  useDeskPage();

  const state = useDesktopState(dockState);
  const offline = usePresence()?.offline === true;
  /** 说话 is held down. */
  const [held, setHeld] = useState(false);
  /** The pointer's press of 说话 is still to get its click. */
  const pressed = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  useRegions(rootRef);
  useContentSize(rootRef);
  useMountedLog('dock');

  const bridge = getBridge();
  const act = (name: 'quickInput' | 'look' | 'talk' | 'collaborate', arg?: string) =>
    bridge.desktop.action(name, arg).catch((e: unknown) => bridge.desktop.notice(t('dock.actionFailed', { reason: reasonOrOff(e) })));
  const talk = !!state?.dock.talking;
  const live = state?.live?.on ? state.live : null;
  const down = () => {
    setHeld(true);
    void act('talk', 'down');
  };
  // The shell's answer comes after the state in which a held take ended.
  const release = (phase: PressPhase) => void act('talk', phase).then(() => setHeld(false));

  const onPressStart = (id: string) => {
    if (id !== 'talk') return;
    pressed.current = true;
    down();
  };
  const onPressEnd = (id: string, end: 'up' | 'cancel') => {
    if (id !== 'talk') return;
    // No click follows a cancelled press.
    pressed.current = end === 'up';
    release(end === 'up' ? 'up' : 'end');
  };
  const pick = (id: string) => {
    if (id === 'quickInput' || id === 'look') void act(id);
    else if (id === 'focus') void act('collaborate', 'focus');
    else if (pressed.current) pressed.current = false;
    // Enter or Space.
    else {
      down();
      release('up');
    }
  };
  const canLook = !!state?.plugins.includes('screen_reading');
  // 说话 greyed for the microphone and 屏幕识读 greyed for its plug-in open their setting rows.
  const pickOff = (id: string) => {
    if (offline || !state) return;
    if (id === 'talk' && state.voice === 'denied') bridge.window.openMain(navRoute({ page: 'settings', group: 'privacy', item: 'microphone' }));
    else if (id === 'look' && !canLook) bridge.window.openMain(navRoute({ page: 'features', item: 'plugins.screen_reading' }));
  };

  const away = offline ? t('dock.agentdOff') : undefined;
  const voice: OptionStackItem = talk ? {
    id: 'talk', icon: 'voice', live: true,
    label: t(live ? (held ? 'dock.talkHoldDraft' : 'dock.talkTapDraft') : held ? 'dock.talkHold' : 'dock.talkTap'),
  } : {
    id: 'talk', icon: 'voice', live: false,
    ...(live ? { label: t('dock.collabVoice') } : { label: t('dock.speak'), hint: t('dock.holdToTalk') }),
    off: away ?? (state?.voice === 'denied' ? t('dock.micDenied') : state?.voice === 'off' ? t('dock.voiceOff') : undefined),
  };
  // While she records only 说话 is left.
  const items: OptionStackItem[] = talk ? [voice] : [
    { id: 'quickInput', label: t('dock.chat'), hint: t('dock.say'), icon: 'g-chat', off: away },
    voice,
    live ? { id: 'focus', label: t('dock.openPanel'), icon: 'awareness', off: away }
      : { id: 'look', label: t('dock.show'), hint: t('dock.lookScreen'), icon: 'awareness', off: away ?? (canLook ? undefined : t('dock.lookOff')) },
  ];

  const dock = state?.dock;
  const open = (!!dock?.open && state?.showHoverHints !== false && !state?.hidden) || talk;
  // Closed, the column stays up until its rows have left.
  const [up, setUp] = useState(open);
  if (open && !up) setUp(true);
  const note = !state?.quiet || talk ? undefined : state.quietUntil === null ? t('chip.quiet') : t('dock.quietUntil', { time: formatClock(state.quietUntil) });
  // Keyed by its rows, not its side: a held 说话 keeps the pointer when the column changes sides.
  const column = (rows: OptionStackItem[], side: 'left' | 'right', withNote: boolean, onLeft?: () => void) =>
    rows.length > 0 && (
      <div key={rows.some((it) => it.id === 'talk') ? 'talk' : 'rest'} className={styles.column} data-region="" data-col={side}>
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
          onLeft={onLeft}
        />
      </div>
    );
  return (
    <div ref={rootRef} className={styles.root} data-surface-root="dock" data-side={dock?.side}>
      {up && (
        <div className={styles.cols} role="group" aria-label={t('dock.label')} data-split={dock?.side === 'split' || undefined}>
          {dock?.side === 'split'
            // The left column has the more rows and is the last to leave.
            ? [column(items.filter((it) => LEFT_ROWS.includes(it.id)), 'left', false, () => setUp(false)), column(items.filter((it) => !LEFT_ROWS.includes(it.id)), 'right', true)]
            : [column(items, dock?.side === 'left' ? 'left' : 'right', true, () => setUp(false))]}
        </div>
      )}
    </div>
  );
}
