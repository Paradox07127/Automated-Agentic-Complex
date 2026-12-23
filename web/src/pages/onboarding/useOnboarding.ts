import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getBridge, type BridgeError, type CharacterEntry, type DesktopState, type OnboardingOps, type OnboardingState } from '../../bridge';
import { failureLine, failureText, parseFailure, type Failure } from '../../domain/errorText';
import i18next from '../../i18n';
import { usePackageImport } from '../character/PackageImport';
import { useDemo } from '../../shell/demo';
import { setRunningPlugins } from '../../shell/plugins';
import { toast } from '../../shell/toast';
import { demoOps, demoRoster } from './demo';

type OpName = 'advance' | 'goto' | 'skip' | 'complete';

const OP_CODES = ['busy', 'invalid_state', 'offline'] as const;

/** A rejected op's `{code, detail}`. */
const rejected = (e: unknown): Failure => {
  const { code = '', detail } = e as Partial<BridgeError>;
  return { code, detail };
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

export type Onboarding = ReturnType<typeof useOnboarding>;

/** The guide's state over the bridge's `onboarding` ops, the roster and what the desktop shows. */
export function useOnboarding() {
  const flags = useDemo();
  const ops = useMemo(() => {
    const base = getBridge().onboarding;
    return window.agenticComplex ? base : demoOps(base, flags.demo, flags.state);
  }, [flags.demo, flags.state]);
  const [s, setS] = useState<OnboardingState | null>(null);
  /** The roster; null until read or when the read fails. */
  const [characters, setCharacters] = useState<CharacterEntry[] | null>(null);
  const [rosterError, setRosterError] = useState<string | null>(null);
  const [reads, setReads] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<OpName | null>(null);
  const [opError, setOpError] = useState<string | null>(null);
  const [state, setState] = useState<DesktopState | null>(null);
  const [switching, setSwitching] = useState(false);
  const busyRef = useRef(false);
  /** This page is not on the guide window's surface, where alone the shell answers the onboarding ops. */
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

  /** The roster marks her at once, and the desk row says 正在出现… until the switch is done. */
  const pick = useCallback(
    (id: string) => {
      if (switching) return;
      setSwitching(true);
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
          setSwitching(false);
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

  /** Runs one op at a time; null while another runs or when it failed. */
  const run = useCallback(
    async (name: OpName, call: (ops: OnboardingOps) => Promise<OnboardingState>) => {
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
  return {
    s, characters, rosterError, current, readCharacters, pick, desk, loadError, elsewhere, busy, opError, run, reload,
    importPackage: () => packages.start(),
    /** The shell's file picker is not back yet: its key waits. */
    packagePicking: packages.picking !== null,
    packageDialog: packages.node,
    /** The desktop's hot keys by settings id (`hk_quick`); empty until the desktop reports. */
    hotkeys: state?.hotkeys ?? {},
  };
}
