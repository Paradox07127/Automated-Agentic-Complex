import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type DesktopState } from '../../bridge';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { bridgeFailure, failureText } from '../../domain/errorText';
import i18next from '../../i18n';
import { navRoute } from '../../shell/nav';
import { OptionStack, type OptionStackItem } from '../../ui/game/OptionStack';
import { useContentSize } from './hooks/useContentSize';
import { useDeskPage } from './hooks/useDeskPage';
import { useDesktopState } from './hooks/useDesktopState';
import { useMountedLog } from './hooks/useMountedLog';
import { usePresence } from './hooks/usePresence';
import { useRegions } from './hooks/useRegions';
import { readPresence } from './tags/presence';
import styles from './DockRoot.module.css';

/** A press of 说话 released sooner than this starts a recording that the next click sends. */
export const TAP_MS = 200;

/** 说话's recording: `hold` ends at the release, `tap` at the next click. */
export type Talk = 'hold' | 'tap' | null;

/** The rows in order; 快速输入, 说话 and 给她看 need agentd, 给她看 also 屏幕识读, and say 已关闭 / 未接入 when they cannot. While she
 *  records only 说话 is left. */
export function dockItems(s: (Pick<DesktopState, 'live' | 'plugins'> & { pips: Pick<DesktopState['pips'], 'voice'> }) | null, presence: unknown, talk: Talk, dictating = false): OptionStackItem[] {
  const p = readPresence(presence);
  const away = p.offline ? i18next.t('surfaces:dock.agentdOff') : undefined;
  const voice: OptionStackItem = {
    id: 'talk',
    label: talk && dictating ? i18next.t(talk === 'hold' ? 'surfaces:dock.talkHoldDraft' : 'surfaces:dock.talkTapDraft')
      : talk === 'hold' ? i18next.t('surfaces:dock.talkHold') : talk === 'tap' ? i18next.t('surfaces:dock.talkTap')
      : s?.live?.on ? i18next.t(s.live.voice ? 'surfaces:dock.collabVoice' : 'surfaces:dock.chatVoice') : i18next.t('surfaces:dock.holdToTalk'),
    icon: 'icon_profile_voice',
    live: talk != null,
    off: talk
      ? undefined
      : (away ??
        (s?.pips.voice === 'denied'
          ? i18next.t('surfaces:dock.micDenied')
          : s?.pips.voice === 'off'
            ? i18next.t('surfaces:dock.voiceOff')
            : undefined)),
  };
  if (talk) return [voice];
  const lookOff = s?.plugins.includes('screen_reading') ? undefined : i18next.t('surfaces:dock.lookOff');
  return [
    { id: 'quickInput', label: i18next.t('surfaces:dock.say'), icon: 'sns_icon_chat', off: away },
    voice,
    s?.live?.on ? { id: 'focus', label: i18next.t('surfaces:dock.openPanel'), icon: 'icon_settings_video', off: away }
      : { id: 'look', label: i18next.t('surfaces:dock.lookScreen'), icon: 'icon_settings_video', off: away ?? lookOff },
  ];
}

/** What the buttons read of the desktop state. */
const dockState = (s: DesktopState | null) =>
  s && { dock: s.dock, live: s.live, pips: { voice: s.pips.voice }, plugins: s.plugins, showHoverHints: s.showHoverHints, hidden: s.hidden, quietUntil: s.quietUntil };

/** The rows of the left column when the buttons flank her (`dock.side` `split`); the others go right. */
const LEFT_ROWS = new Set(['quickInput', 'talk']);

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
  const presence = usePresence();
  const [talk, setTalk] = useState<Talk>(null);
  const toPanel = useRef(false);
  const press = useRef<{ at: number; pointer: boolean } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  useRegions(rootRef);
  useContentSize(rootRef);
  useMountedLog('dock');

  const bridge = getBridge();
  const reportFailure = (e: unknown) => {
    const f = bridgeFailure(e);
    const reason = f.code === 'plugin_off' ? t('quickInput.pluginOff') : failureText({ status: 0, ...f }).text;
    bridge.desktop.notice(t('dock.actionFailed', { reason }));
  };
  const act = (name: 'quickInput' | 'look' | 'talk', arg?: string) =>
    void bridge.desktop.action(name, arg).catch((e: unknown) => {
      if (name === 'talk') setTalk(null);
      reportFailure(e);
    });
  const recording = !!state?.dock?.talking;
  const previous = useRef(recording);
  useEffect(() => {
    // A destination change applies on the next press. Only the recording owner can end this one.
    if (previous.current && !recording) setTalk(null);
    previous.current = recording;
  }, [recording]);
  const start = (mode: Talk) => {
    toPanel.current = !!state?.live?.on && state.live.voice;
    setTalk(mode);
    act('talk', 'start');
  };
  const stop = () => {
    setTalk(null);
    act('talk', 'stop');
  };

  const onPressStart = (id: string) => {
    if (id !== 'talk') return;
    press.current = { at: performance.now(), pointer: true };
    if (talk === 'tap') stop();
    else if (!talk) start('hold');
  };
  const onPressEnd = (id: string, end: 'up' | 'cancel') => {
    const p = press.current;
    if (id !== 'talk' || !p?.pointer) return;
    if (end === 'cancel') {
      // No click follows a cancelled press, so pick() has nothing to swallow.
      press.current = null;
      if (talk) stop();
      return;
    }
    if (talk !== 'hold') return;
    if (performance.now() - p.at < TAP_MS) setTalk('tap');
    else stop();
  };
  const pick = (id: string) => {
    if (id === 'talk') {
      // A click the pointer made was handled at its press; Enter or Space toggles.
      if (press.current?.pointer) press.current = null;
      else if (talk) stop();
      else start('tap');
      return;
    }
    if (id === 'quickInput') act('quickInput');
    else if (id === 'look') act('look');
    else if (id === 'focus') void bridge.desktop.action('collaborate', 'focus').catch(reportFailure);
  };
  // 说话 greyed for the microphone and 屏幕识读 greyed for its plug-in open their setting rows.
  const pickOff = (id: string) => {
    if (readPresence(presence).offline) return;
    if (id === 'talk' && state?.pips.voice === 'denied') bridge.window.openMain(navRoute({ page: 'settings', group: 'privacy', item: 'microphone' }));
    else if (id === 'look' && state && !state.plugins.includes('screen_reading')) bridge.window.openMain(navRoute({ page: 'settings', group: 'perm', item: 'plugins.screen_reading' }));
  };

  const dock = state?.dock;
  const shown = !!dock?.open && state?.showHoverHints !== false && !state?.hidden;
  const open = shown || !!talk;
  // Closed, the column stays up until its rows have left.
  const [up, setUp] = useState(open);
  if (open && !up) setUp(true);
  const quietUntil = state?.quietUntil != null && state.quietUntil > Date.now() ? state.quietUntil : null;
  const items = dockItems(state, presence, talk, toPanel.current);
  const note = quietUntil != null && !talk ? t('dock.quietUntil', { time: formatClock(quietUntil) }) : undefined;
  const split = dock?.side === 'split';
  const column = (rows: OptionStackItem[], side: 'left' | 'right', withNote: boolean) =>
    rows.length > 0 && (
      <div key={side} className={styles.column} data-region="" data-col={side}>
        <OptionStack
          items={rows}
          side={side}
          compact={dock?.compact && !state?.live?.on}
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
        <div className={styles.cols} role="group" aria-label={t('dock.label')} data-split={split || undefined}>
          {split
            ? [column(items.filter((it) => LEFT_ROWS.has(it.id)), 'left', false), column(items.filter((it) => !LEFT_ROWS.has(it.id)), 'right', true)]
            : column(items, dock?.side === 'left' ? 'left' : 'right', true)}
        </div>
      )}
    </div>
  );
}
