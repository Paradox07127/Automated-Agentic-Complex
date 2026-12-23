import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { getBridge, type BridgeError, type CharacterEntry, type DesktopState, type OnboardingOps, type OnboardingState } from '../../bridge';
import { failureLine, failureText, parseFailure, type Failure } from '../../domain/errorText';
import i18next from '../../i18n';
import { usePackageImport } from '../character/PackageImport';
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
  const f = rejected(e);
  const code = OP_CODES.find((c) => c === f.code);
  return code ? i18next.t(`onboarding:op.${code}`) : failureText({ status: 0, code: f.code, detail: f.detail ?? null }).text;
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
  /** The shell's file picker `importPackage` opened is not back yet: its key waits. */
  packagePicking: boolean;
  /** The relation dialog of `importPackage`'s check; null while none is open. */
  packageDialog: ReactNode;
  desk: Desk;
  /** The desktop's hot keys by settings id (`hk_quick`); empty until the desktop reports. */
  hotkeys: Record<string, string>;
  loadError: string | null;
  /** This page is not on the guide window's surface, where alone the shell answers the onboarding ops. */
  elsewhere: boolean;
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
  const elsewhere = getBridge().surface !== 'onboarding';

  const reload = useCallback(() => {
    if (elsewhere) return;
    setLoadError(null);
    ops.state().then(setS, (e: unknown) => setLoadError(opErrorText(e)));
  }, [ops, elsewhere]);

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

  // A character imported or switched elsewhere (the main window) changes the desktop's: read the roster again.
  const shown = useRef<string | null>(null);
  useEffect(
    () =>
      getBridge().desktop.onState((next) => {
        setState(next);
        setRunningPlugins(next.plugins);
        const now = [next.character?.id ?? '', ...next.characters.map((c) => c.id)].join('\n');
        if (shown.current !== null && shown.current !== now) readCharacters();
        shown.current = now;
      }),
    [readCharacters],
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
            toast(i18next.t('onboarding:op.switchFailed', { reason: failureLine(failure, SWITCH_PART[r.stage]) }), { severity: 'danger', persistent: true });
          },
          (e: unknown) => toast(i18next.t('onboarding:op.switchFailed', { reason: failureLine(rejected(e), 'shell') }), { severity: 'danger', persistent: true }),
        )
        .finally(() => {
          setSwitching(null);
          readCharacters();
        });
    },
    [switching, readCharacters],
  );

  // The character an import adds becomes the picked one; a package installed over hers leaves her so.
  const packages = usePackageImport(toast, (ids) => {
    readCharacters();
    const made = ids[0];
    if (made !== undefined && made !== characters?.find((c) => c.active)?.id) pick(made);
  });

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
  return { s, characters, rosterError, current, readCharacters, pick, importPackage: () => packages.start(), packagePicking: packages.picking !== null, packageDialog: packages.node, desk, hotkeys: state?.hotkeys ?? {}, loadError, elsewhere, busy, opError, run, reload };
}
