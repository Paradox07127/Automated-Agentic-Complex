import { createElement, Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { getBridge, type ActionProgress, type ActionSpeed, type AvatarAction } from '../../bridge';
import type { Toast } from '../../shell/feedback';
import i18next from '../../i18n';
import { bridgeFailure, failureLine } from '../../domain/errorText';
import { PLAY_REFUSED, playRefusedSeverity, playStopped } from '../../features/character/labels';
import { ADJUSTED, SECTIONS } from './labels';
import type { MotionGroup } from './MotionTable';
import { failureReason } from './operatorScene';
import type { StageStatus } from './Stage';

const ORDER = Object.keys(SECTIONS);
const SAVE_REFUSED = ['wrong_character', 'switching', 'not_ready', 'character_changed'] as const;
const saveRefused = (code: string) =>
  code === 'not_implemented' ? i18next.t('features:character.notSupported')
    : (SAVE_REFUSED as readonly string[]).includes(code) ? i18next.t(`character:save.refused.${code as (typeof SAVE_REFUSED)[number]}`) : undefined;
/** How long the stage says 桌面播放中 for a motion without a duration. */
const UNTIMED_MS = 3000;

/** Actions grouped by section in the host's order (unknown keys last), each numbered by its place in the host's list. */
export function groupMotions(actions: AvatarAction[]): MotionGroup[] {
  const keys = [...new Set(actions.map((a) => a.section ?? ''))].sort((a, b) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99));
  const at = new Map(actions.map((a, i) => [a, String(i + 1).padStart(2, '0')]));
  return keys.map((key) => ({
    key,
    name: SECTIONS[key]?.name ?? (key || i18next.t('character:sections.other')),
    rows: actions.filter((a) => (a.section ?? '') === key).map((a) => ({ a, no: at.get(a) ?? '' })),
  }));
}

/** Why the desktop cannot preview the motion now; null when it can. */
export function blockedReason(a: AvatarAction | undefined, offline: boolean, switching: boolean): string | null {
  if (offline) return i18next.t('character:shared.notRunning');
  if (switching) return i18next.t('character:shared.switchLock');
  if (!a) return i18next.t('character:preview.noPick');
  if (a.missing) return i18next.t('character:preview.missing', { reason: a.missingReason ?? i18next.t('character:motionTable.missing') });
  if (a.playable === false) return i18next.t('character:motionTable.noPlay');
  return null;
}

/** The line under the stage beside 桌面预览: why it cannot play (a `warn`), else what holds it or what the desktop plays, else that BGM keeps it at 1×. */
export function deckLine(why: string | null, blocked: string | null, play: ReturnType<typeof useMotions>['play'], oneSpeed: boolean): StageStatus | null {
  if (why) return { text: why, tone: 'warn' };
  if (blocked) return { text: blocked };
  if (play?.loop) return { text: i18next.t('character:preview.looping', { label: play.label }) };
  const playing = play && i18next.t('character:preview.playing', { label: play.label });
  if (play?.clock && play.durationS != null) return { text: createElement(Fragment, null, playing, createElement(PlayTime, { clock: play.clock, durationS: play.durationS })) };
  if (play) return { text: `${playing}${play.progress != null && play.durationS != null ? ` ${(play.progress * play.durationS).toFixed(1)} / ${play.durationS.toFixed(1)} s` : ''}` };
  return oneSpeed ? { text: i18next.t('character:preview.bgm') } : null;
}

/** A play the page times itself: from `t0` (ms since the epoch) over `ms`. */
export interface PlayClock {
  t0: number;
  ms: number;
}

/** 0–1 of `clock` now, null without one; only the component that calls it draws again, 10 times a second. */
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

/** ` 1.2 / 3.0 s` of a timed play. */
function PlayTime({ clock, durationS }: { clock: PlayClock; durationS: number }) {
  const progress = useClock(clock) ?? 0;
  return ` ${(progress * durationS).toFixed(1)} / ${durationS.toFixed(1)} s`;
}

export interface Play {
  id: string;
  t0: number;
  speed: number;
  /** Plays until `stop`: no progress, no end of its own. */
  loop: boolean;
  /** The shell has reported it: its end is the report's, not the clock's. */
  reported?: boolean;
}

/** `character`'s switch drafts saved as one group (`save`) or one switch saved as it flips (`apply`), and the desktop preview with its progress, the shell's `reported` one when it
 *  sends one, else local; another character starts with none. */
export function useMotions(o: { character: string; actions: AvatarAction[]; toast: Toast; seed?: Record<string, boolean>; playing?: string | null;
  reported?: ActionProgress | null }) {
  const [draft, setChanged] = useState<Record<string, boolean>>(() => o.seed ?? {});
  // What the last save answered, over `actions` until they are read again.
  const [saved, setSaved] = useState<Record<string, boolean>>({});
  const [savedOver, setSavedOver] = useState(o.actions);
  if (savedOver !== o.actions && Object.keys(saved).length > 0) setSaved({});
  // A draft switch of an action she no longer has is neither shown nor sent.
  const changed = useMemo(() => Object.fromEntries(Object.entries(draft).filter(([id]) => o.actions.some((a) => a.id === id))), [draft, o.actions]);
  const [play, setPlay] = useState<Play | null>(() => (o.playing ? { id: o.playing, t0: Date.now(), speed: 1, loop: false } : null));
  const [owner, setOwner] = useState(o.character);
  if (owner !== o.character) {
    setOwner(o.character);
    setChanged({});
    setSaved({});
    // The switch restarted the avatar, which ended what she played.
    setPlay(null);
  }
  const [saving, setSaving] = useState(0);
  // Per action, the newest save that sent it: an older answer neither clears its draft nor lands over it.
  const newest = useRef<Record<string, number>>({});
  const sends = useRef(0);
  // Per action, how many saves that sent it have not answered yet.
  const out = useRef<Record<string, number>>({});
  const [previewing, setPreviewing] = useState(false);
  const base = (a: AvatarAction) => saved[a.id] ?? a.enabled;
  const value = useCallback((a: AvatarAction) => changed[a.id] ?? saved[a.id] ?? a.enabled, [changed, saved]);
  const reported = play && o.reported?.id === play.id ? o.reported : null;
  if (play && reported && !play.reported) setPlay({ ...play, reported: true });
  if (play?.reported && !reported) setPlay(null);
  const playing = play ? o.actions.find((a) => a.id === play.id) : undefined;
  const dur = play && !play.loop && playing?.durationS != null ? (playing.durationS * 1000) / play.speed : null;
  const progress = reported ? reported.tS / reported.durationS : null;
  // Timed here until the shell reports it; `useClock` draws its progress where it shows.
  const clock = play && !reported && !o.playing && dur != null ? { t0: play.t0, ms: dur } : null;

  const qc = useContext(QueryClientContext);

  useEffect(() => {
    if (!play || play.loop || play.reported || o.playing) return;
    const t = window.setTimeout(() => setPlay(null), dur == null ? UNTIMED_MS : Math.max(0, play.t0 + dur - Date.now()));
    return () => window.clearTimeout(t);
  }, [play, dur, o.playing]);

  const toggle = (a: AvatarAction, on: boolean) => {
    // A save still out may land the other value: a flip back stays a change until it answers.
    const sending = (out.current[a.id] ?? 0) > 0;
    setChanged((c) => {
      const next = { ...c };
      if (on === base(a) && !sending) delete next[a.id];
      else next[a.id] = on;
      return next;
    });
  };

  /** `once`: a single switch saved as it flips; it goes back when the save fails and says nothing when it lands as sent. */
  const send = (sent: Record<string, boolean>, once: boolean) => {
    const n = Object.keys(sent).length;
    const k = ++sends.current;
    for (const id of Object.keys(sent)) {
      newest.current[id] = k;
      out.current[id] = (out.current[id] ?? 0) + 1;
    }
    const stale = (id: string) => id in sent && newest.current[id] !== k;
    // A switch changed again while the save was out stays a change.
    const settle = () => setChanged((c) => Object.fromEntries(Object.entries(c).filter(([id, v]) => sent[id] !== v || stale(id))));
    setSaving((x) => x + 1);
    getBridge()
      .avatar.setActionSwitches(o.character, sent)
      .then(
        (r) => {
          if (r.error) {
            if (once) settle();
            return o.toast(i18next.t('character:save.failed', { reason: saveRefused(r.error) ?? failureLine({ code: r.error }, 'renderer') }), { severity: 'danger' });
          }
          // The host's table is the truth: it may keep required, missing or last-in-section actions on.
          setSaved((x) => ({ ...x, ...Object.fromEntries(Object.entries(r.switches).filter(([id]) => !stale(id))) }));
          setSavedOver(o.actions);
          settle();
          // `saved` goes with this hook: the page under 动作编排 mounts it again over her actions read anew.
          void qc?.invalidateQueries({ queryKey: ['character', 'motions'] });
          const back = r.adjusted.map((a) =>
            i18next.t('character:save.backItem', {
              label: o.actions.find((m) => m.id === a.id)?.label ?? a.id,
              reason: ADJUSTED[a.reason] ?? failureLine({ code: a.reason }, 'renderer'),
            }));
          if (back.length) o.toast(i18next.t('character:save.restored', { items: back.join(i18next.t('character:save.join')) }));
          else if (!once) o.toast(i18next.t('character:save.saved', { count: n }));
        },
        (e: unknown) => {
          if (once) settle();
          o.toast(i18next.t('character:save.failed', { reason: saveRefused(bridgeFailure(e).code ?? '') ?? failureReason(e) }), { severity: 'danger' });
        },
      )
      .finally(() => {
        for (const id of Object.keys(sent)) out.current[id] = (out.current[id] ?? 1) - 1;
        setSaving((x) => x - 1);
      });
  };

  const save = () => send(changed, false);

  const apply = (a: AvatarAction, on: boolean) => {
    // Kept as a change until its own save answers, even when it is back at the saved value.
    setChanged((c) => ({ ...c, [a.id]: on }));
    send({ [a.id]: on }, true);
  };

  const preview = async (a: AvatarAction, speed: ActionSpeed, loop = false) => {
    if (previewing) return;
    setPreviewing(true);
    const of = o.character;
    try {
      const avatar = getBridge().avatar;
      if (!(await avatar.state()).visible) {
        await avatar.setVisible(true);
        if (!(await avatar.state()).visible) {
          o.toast(i18next.t('character:preview.hidden'), { severity: 'danger' });
          return;
        }
      }
      if (loop) await avatar.playAction(a.id, speed, { loop: true });
      else await avatar.playAction(a.id, speed);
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
          o.toast(i18next.t('character:preview.stopFailed', {
            reason: i18next.t(bridgeFailure(e).code === 'not_implemented' ? 'features:character.notSupported' : 'features:character.rendererNoResponse'),
          }), { severity: 'danger' }),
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
    changed,
    toggle,
    apply,
    undo: () => setChanged({}),
    save,
    saving: saving > 0,
    preview,
    previewing,
    stop,
    play: play && playing ? { label: playing.label, speed: play.speed, progress: o.playing ? 0.42 : progress, clock, id: playing.id, loop: play.loop, durationS: playing.durationS ?? null } : null,
  };
}
