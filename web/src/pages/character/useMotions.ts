import { createElement, Fragment, useContext, useEffect, useRef, useState } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { getBridge, type ActionProgress, type ActionSpeed, type AvatarAction } from '../../bridge';
import type { Toast } from '../../shell/feedback';
import i18next from '../../i18n';
import { bridgeFailure, failureLine, shellReason } from '../../domain/errorText';
import { PLAY_REFUSED, playRefusedSeverity, playStopped } from '../../features/character/labels';
import { playsOld, readGraph, type MotionGraph } from './graph/graph';
import { ADJUSTED, SECTIONS } from './labels';
import type { MotionGroup } from './MotionTable';
import type { StageStatus } from './Stage';

const ORDER = Object.keys(SECTIONS);
const SAVE_REFUSED = ['wrong_character', 'switching', 'not_ready', 'character_changed'] as const;
const saveRefused = (code: string) =>
  (SAVE_REFUSED as readonly string[]).includes(code) ? i18next.t(`character:save.refused.${code as (typeof SAVE_REFUSED)[number]}`) : undefined;
/** How long the stage says 桌面播放中 for a motion without a duration. */
const UNTIMED_MS = 3000;

export function groupMotions(actions: AvatarAction[]): MotionGroup[] {
  const keys = [...new Set(actions.map((a) => a.section ?? ''))].sort((a, b) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99));
  const at = new Map(actions.map((a, i) => [a, i + 1]));
  return keys.map((key) => ({
    key,
    name: SECTIONS[key]?.name ?? (key || i18next.t('character:sections.other')),
    rows: actions.filter((a) => (a.section ?? '') === key).map((a) => ({ a, no: at.get(a)! })),
  }));
}

export function blockedReason(a: AvatarAction | undefined, offline: boolean, switching: boolean): string | null {
  if (offline) return i18next.t('character:shared.notRunning');
  if (switching) return i18next.t('character:shared.switchLock');
  if (!a) return i18next.t('character:preview.noPick');
  if (a.missing) return i18next.t('character:preview.missing', { reason: a.missingReason ?? i18next.t('character:motionTable.missing') });
  if (a.playable === false) return i18next.t('character:motionTable.noPlay');
  return null;
}

export function deckLine(why: string | null, blocked: string | null, play: ReturnType<typeof useMotions>['play']): StageStatus | null {
  if (why) return { text: why, tone: 'warn' };
  if (blocked) return { text: blocked };
  if (play?.loop) return { text: i18next.t('character:preview.looping', { label: play.label }) };
  const playing = play && i18next.t('character:preview.playing', { label: play.label });
  if (play?.clock && play.durationS != null) return { text: createElement(Fragment, null, playing, createElement(PlayTime, { clock: play.clock, durationS: play.durationS })) };
  if (play) return { text: `${playing}${play.progress != null && play.durationS != null ? timeText(play.progress, play.durationS) : ''}` };
  return null;
}

/** A play the page times itself: from `t0` (ms since the epoch) over `ms`. */
export interface PlayClock {
  t0: number;
  ms: number;
}

export function useClock(clock: PlayClock | null | undefined): number | null {
  const [, tick] = useState(0);
  const t0 = clock?.t0;
  const ms = clock?.ms;
  useEffect(() => {
    if (t0 == null) return;
    const t = window.setInterval(() => tick((x) => x + 1), 100);
    return () => window.clearInterval(t);
  }, [t0, ms]);
  return t0 != null && ms != null ? Math.min(1, (Date.now() - t0) / ms) : null;
}

const timeText = (progress: number, durationS: number) => ` ${(progress * durationS).toFixed(1)} / ${durationS.toFixed(1)} s`;
const PlayTime = ({ clock, durationS }: { clock: PlayClock; durationS: number }) => timeText(useClock(clock) ?? 0, durationS);

interface Play {
  id: string;
  t0: number;
  speed: number;
  loop: boolean;
  /** The shell has reported it: its end is the report's, not the clock's. */
  reported?: boolean;
}

export function useMotions(o: { character: string; actions: AvatarAction[]; toast: Toast; playing?: string | null;
  reported?: ActionProgress | null }) {
  // Flips the host has not answered yet.
  const [draft, setDraft] = useState<Record<string, boolean>>({});
  // What the last save answered, over `actions` until they are read again.
  const [saved, setSaved] = useState<Record<string, boolean>>({});
  const [savedOver, setSavedOver] = useState(o.actions);
  if (savedOver !== o.actions && Object.keys(saved).length > 0) setSaved({});
  const [play, setPlay] = useState<Play | null>(() => (o.playing ? { id: o.playing, t0: Date.now(), speed: 1, loop: false } : null));
  const [owner, setOwner] = useState(o.character);
  if (owner !== o.character) {
    setOwner(o.character);
    setDraft({});
    setSaved({});
    // The switch restarted the avatar, which ended what she played.
    setPlay(null);
  }
  // Per action, how often it was flipped: an older answer neither clears its draft nor lands over it.
  const newest = useRef<Record<string, number>>({});
  const [previewing, setPreviewing] = useState(false);
  const value = (a: AvatarAction) => draft[a.id] ?? saved[a.id] ?? a.enabled;
  const reported = play && o.reported?.id === play.id ? o.reported : null;
  if (play && reported && !play.reported) setPlay({ ...play, reported: true });
  if (play?.reported && !reported) setPlay(null);
  const playing = play ? o.actions.find((a) => a.id === play.id) : undefined;
  const dur = play && !play.loop && playing?.durationS != null ? (playing.durationS * 1000) / play.speed : null;
  const progress = reported ? reported.tS / reported.durationS : null;
  const clock = play && !reported && !o.playing && dur != null ? { t0: play.t0, ms: dur } : null;

  const qc = useContext(QueryClientContext);

  useEffect(() => {
    if (!play || play.loop || play.reported || o.playing) return;
    const t = window.setTimeout(() => setPlay(null), dur == null ? UNTIMED_MS : Math.max(0, play.t0 + dur - Date.now()));
    return () => window.clearTimeout(t);
  }, [play, dur, o.playing]);

  const apply = (a: AvatarAction, on: boolean) => {
    const n = (newest.current[a.id] = (newest.current[a.id] ?? 0) + 1);
    const latest = () => newest.current[a.id] === n;
    setDraft((c) => ({ ...c, [a.id]: on }));
    const settle = () => latest() && setDraft((c) => Object.fromEntries(Object.entries(c).filter(([id]) => id !== a.id)));
    const failed = (code: string, reason: string) => {
      settle();
      o.toast(i18next.t('character:save.failed', { reason: saveRefused(code) ?? reason }), { severity: 'danger' });
    };
    getBridge()
      .avatar.setActionSwitches(o.character, { [a.id]: on })
      .then(
        (r) => {
          if (r.error) return failed(r.error, failureLine({ code: r.error }, 'renderer'));
          // The host's table is the truth: it may keep required, missing or last-in-section actions on.
          setSaved((x) => ({ ...x, ...Object.fromEntries(Object.entries(r.switches).filter(([id]) => id !== a.id || latest())) }));
          setSavedOver(o.actions);
          settle();
          void qc?.invalidateQueries({ queryKey: ['character', 'motions'] });
          const back = r.adjusted.map((b) =>
            i18next.t('character:save.backItem', {
              label: o.actions.find((m) => m.id === b.id)?.label ?? b.id,
              reason: ADJUSTED[b.reason] ?? failureLine({ code: b.reason }, 'renderer'),
            }));
          if (back.length) o.toast(i18next.t('character:save.restored', { items: back.join(i18next.t('character:save.join')) }));
        },
        (e: unknown) => failed(bridgeFailure(e).code ?? '', shellReason(e)),
      );
  };

  const preview = async (a: AvatarAction, speed: ActionSpeed, loop: boolean) => {
    if (previewing) return;
    setPreviewing(true);
    const of = o.character;
    try {
      const { app, avatar } = getBridge();
      if ((await app.runtime()).visibility.hidden) {
        await avatar.setVisible(true);
        if ((await app.runtime()).visibility.hidden) {
          o.toast(i18next.t('character:preview.hidden'), { severity: 'danger' });
          return;
        }
      }
      const starts = (g: MotionGraph) => g.clips.filter((c) => c.uses.some((u) => u.type === 'action' && u.key === a.id)).map((c) => c.name);
      if (await playsOld(() => readGraph(of), starts)) return o.toast(i18next.t('character:preview.playLater'), { severity: 'warning' });
      await avatar.playAction(a.id, speed, { loop });
      // The page went, or another character came, while the host was still starting it: nobody here could stop that loop.
      if (gone.current || shown.current !== of) {
        if (loop) void stop();
        return;
      }
      setPlay({ id: a.id, t0: Date.now(), speed, loop });
    } catch (e) {
      const code = bridgeFailure(e).code ?? '';
      if (!playStopped(code)) o.toast(PLAY_REFUSED[code] ?? i18next.t('character:preview.unconfirmed'), { severity: playRefusedSeverity(code) });
    } finally { setPreviewing(false); }
  };

  const stop = () =>
    getBridge()
      .avatar.stopAction()
      .then(
        () => setPlay(null),
        (e: unknown) =>
          o.toast(i18next.t('character:preview.stopFailed', { reason: shellReason(e) }), { severity: 'danger' }),
      );

  // A loop has no end of its own: leaving the page ends it, so the desktop does not loop on unseen.
  const stopLoop = useRef<(() => void) | null>(null);
  stopLoop.current = play?.loop ? stop : null;
  const gone = useRef(false);
  const shown = useRef(o.character);
  shown.current = o.character;
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      stopLoop.current?.();
    };
  }, []);

  return {
    value,
    apply,
    preview,
    previewing,
    stop,
    play: play && playing ? { label: playing.label, progress: o.playing ? 0.42 : progress, clock, id: playing.id, loop: play.loop, durationS: playing.durationS ?? null } : null,
  };
}
