import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getBridge, type BridgeError, type CharacterEntry, type DesktopState, type OnboardingOps, type OnboardingState } from '../../bridge';
import { CATALOG_SYNC_UNCONFIRMED, catalogSyncWarning, failureLine, failureText, parseFailure, type Failure } from '../../domain/errorText';
import i18next from '../../i18n';
import { useDemo } from '../../shell/demo';
import { setRunningPlugins } from '../../shell/plugins';
import { toast } from '../../shell/toast';
import { demoOps, demoRoster } from './demo';

export type OpName = 'advance' | 'back' | 'goto' | 'skip' | 'complete';

const OP_CODES = ['busy', 'invalid_state', 'offline'] as const;

/** A rejected op's `{code, detail}`. */
const rejected = (e: unknown): Failure => {
  const err = (e ?? {}) as Partial<BridgeError>;
  return { code: err.code ?? '', detail: err.detail };
};

/** prepare and commit are agentd's steps, avatar the renderer's. */
const SWITCH_PART = { prepare: 'agentd', avatar: 'renderer', commit: 'agentd' } as const;

function opErrorText(e: unknown): string {
  const err = (e ?? {}) as Partial<BridgeError>;
  const code = OP_CODES.find((c) => c === err.code);
  return code ? i18next.t(`onboarding:op.${code}`) : failureText({ status: 0, code: err.code ?? null, detail: err.detail ?? null }).text;
}

/** Whether she is on the desktop: unread until the desktop reports, appearing while a switch loads her. */
export type Desk = 'unread' | 'appearing' | 'here' | 'hidden';

export interface Onboarding {
  s: OnboardingState | null;
  /** The roster; null until read or when the read fails. */
  characters: CharacterEntry[] | null;
  /** Why the last roster read failed; null once it succeeds. */
  rosterError: string | null;
  /** The active character of the roster. */
  current: CharacterEntry | null;
  readCharacters: () => void;
  /** `character.switchTo`; the roster marks her at once and the desk row says 正在出现… until the switch is done. */
  pick: (id: string) => void;
  importPackage: () => void;
  desk: Desk;
  /** The desktop's hot keys by settings id (`hk_quick`); empty until the desktop reports. */
  hotkeys: Record<string, string>;
  loadError: string | null;
  /** The op in flight; others wait for it. */
  busy: OpName | null;
  opError: string | null;
  run: (name: OpName, call: (ops: OnboardingOps) => Promise<OnboardingState>) => Promise<OnboardingState | null>;
  reload: () => void;
}

/** The guide's state over the bridge's `onboarding` ops, the roster and what the desktop shows. */
export function useOnboarding(): Onboarding {
  const flags = useDemo();
  const ops = useMemo(() => {
    const base = getBridge().onboarding;
    return window.agenticComplex ? base : demoOps(base, flags.demo, flags.state);
  }, [flags.demo, flags.state]);
  const [s, setS] = useState<OnboardingState | null>(null);
  const [characters, setCharacters] = useState<CharacterEntry[] | null>(null);
  const [rosterError, setRosterError] = useState<string | null>(null);
  const [reads, setReads] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<OpName | null>(null);
  const [opError, setOpError] = useState<string | null>(null);
  const [state, setState] = useState<DesktopState | null>(null);
  const [switching, setSwitching] = useState<string | null>(null);
  const busyRef = useRef(false);

  const reload = useCallback(() => {
    setLoadError(null);
    ops.state().then(setS, (e: unknown) => setLoadError(opErrorText(e)));
  }, [ops]);

  useEffect(reload, [reload]);

  useEffect(() => {
    let live = true;
    getBridge()
      .character.list()
      .then(
        (list) => {
          if (!live) return;
          setRosterError(null);
          setCharacters(window.agenticComplex ? list : demoRoster(flags.demo, list));
        },
        (e: unknown) => live && setRosterError(i18next.t('ui:pageIssues.readFailed', { what: i18next.t('onboarding:char.roster'), reason: opErrorText(e) })),
      );
    return () => {
      live = false;
    };
  }, [reads, flags.demo]);
  const readCharacters = useCallback(() => setReads((n) => n + 1), []);

  useEffect(
    () =>
      getBridge().desktop.onState((next) => {
        setState(next);
        setRunningPlugins(next.plugins);
      }),
    [],
  );

  const pick = useCallback(
    (id: string) => {
      if (switching) return;
      setSwitching(id);
      setCharacters((list) => list?.map((c) => ({ ...c, active: c.id === id })) ?? list);
      getBridge()
        .character.switchTo(id)
        .then(
          (r) => {
            if (r.ok) return;
            const failure = { ...parseFailure(r.reason), ...(r.detail ? { detail: r.detail } : {}) };
            toast(i18next.t('onboarding:op.switchFailed', { reason: failureLine(failure, SWITCH_PART[r.stage] ?? 'renderer') }), { severity: 'danger', persistent: true });
          },
          (e: unknown) => toast(i18next.t('onboarding:op.switchFailed', { reason: failureLine(rejected(e), 'shell') }), { severity: 'danger' }),
        )
        .finally(() => {
          setSwitching(null);
          readCharacters();
        });
    },
    [switching, readCharacters],
  );

  const importPackage = useCallback(
    () =>
      void getBridge()
        .character.importPackage()
        .then(
          (r) => {
            if (r.ok) {
              toast(i18next.t('onboarding:op.imported'));
              readCharacters();
            } else if (r.reason === CATALOG_SYNC_UNCONFIRMED) {
              toast(catalogSyncWarning(), { severity: 'warning', persistent: true });
              readCharacters();
            } else if (r.reason === 'cancelled') toast(i18next.t('onboarding:op.importCanceled'));
            else toast(i18next.t('onboarding:op.importFailed', { reason: failureLine(parseFailure(r.reason), 'import') }), { severity: 'danger', persistent: true });
          },
          (e: unknown) =>
            toast(i18next.t('onboarding:op.importFailed', { reason: (e as { code?: string } | null)?.code === 'not_implemented' ? i18next.t('onboarding:op.importUnsupported') : failureLine(rejected(e), 'import') }), { severity: 'danger' }),
        ),
    [readCharacters],
  );

  const run = useCallback<Onboarding['run']>(
    async (name, call) => {
      if (busyRef.current) return null;
      busyRef.current = true;
      setBusy(name);
      setOpError(null);
      try {
        const next = await call(ops);
        setS(next);
        return next;
      } catch (e) {
        setOpError(opErrorText(e));
        return null;
      } finally {
        busyRef.current = false;
        setBusy(null);
      }
    },
    [ops],
  );

  const current = characters?.find((c) => c.active) ?? null;
  const desk: Desk = switching ? 'appearing' : state === null ? 'unread' : state.hidden ? 'hidden' : 'here';
  return { s, characters, rosterError, current, readCharacters, pick, importPackage, desk, hotkeys: state?.hotkeys ?? {}, loadError, busy, opError, run, reload };
}
