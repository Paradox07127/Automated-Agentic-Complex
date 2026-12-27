import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getBridge, type CharacterEntry, type DesktopState, type OnboardingStep } from '../../bridge';
import { explain } from '../../domain/errorText';
import { ROSTER_KEY, useRoster } from '../../data/roster';
import { renderedCharacter, useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { switchCharacter } from '../../features/character/switchCharacter';
import { RUNTIME_DOWN } from '../../features/character/useHostCharacter';
import i18next from '../../i18n';
import { usePackageImport } from '../character/PackageImport';
import { STEP_IDS } from './copy';
import { setRunningPlugins } from '../../shell/plugins';
import { settled, toast } from '../../shell/toast';

/** The open step, so that a reload of the window stays on it; a new window starts at 1. */
const STEP_KEY = 'onboarding.step';

/** Whether she is on the desktop: unread until the desktop reports, appearing while a switch loads her. */
export type Desk = 'unread' | 'appearing' | 'here' | 'hidden' | 'text' | 'offline';

export type Onboarding = ReturnType<typeof useOnboarding>;

/** The guide's step and end, the roster and what the desktop shows. */
export function useOnboarding() {
  const [step, setStep] = useState(() => STEP_IDS.find((n) => String(n) === sessionStorage.getItem(STEP_KEY)) ?? 1);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  const roster = useRoster();
  const { refetch } = roster;
  const readCharacters = useCallback(() => void refetch(), [refetch]);
  /** null until read. */
  const characters = roster.data ?? null;
  const rosterError = roster.error && i18next.t('ui:pageIssues.readFailed', { what: i18next.t('onboarding:char.roster'), reason: explain(roster.error).text });
  const client = useQueryClient();
  const [state, setState] = useState<DesktopState | null>(null);
  const [switching, setSwitching] = useState(false);
  /** This page is not on the guide window's surface, where alone the shell ends the guide. */
  const elsewhere = getBridge().surface !== 'onboarding';

  // A character imported or switched elsewhere (the main window) changes the desktop's: read the roster again.
  const shown = useRef<string | null>(null);
  const runtime = useRuntimeSnapshot();
  useEffect(
    () =>
      getBridge().desktop.onState((next) => {
        setState(next);
        setRunningPlugins(next.plugins);
      }),
    [],
  );
  const now = state && runtime && [runtime.character.current ?? runtime.avatar.character ?? '', ...state.characters.map((c) => c.id)].join('\n');
  useEffect(() => {
    if (shown.current !== null && shown.current !== now) readCharacters();
    shown.current = now;
  }, [now, readCharacters]);

  /** The roster marks her at once, and the desk row says 正在出现… until the switch is done. */
  const pick = useCallback(
    (id: string) => {
      if (switching) return;
      setSwitching(true);
      client.setQueryData<CharacterEntry[]>(ROSTER_KEY, (list) => list?.map((c) => ({ ...c, active: c.id === id })));
      void switchCharacter(id)
        .then((f) => (f ? toast(i18next.t('onboarding:op.switchFailed', { reason: f.reason }), { severity: 'danger', about: ['character'] }) : settled(['character'])))
        .finally(() => {
          setSwitching(false);
          readCharacters();
        });
    },
    [client, switching, readCharacters],
  );

  // The character an import adds becomes the picked one; a package installed over hers leaves her so.
  const packages = usePackageImport(toast, (ids) => {
    readCharacters();
    const made = ids[0];
    if (made !== undefined && made !== characters?.find((c) => c.active)?.id) pick(made);
  });

  const goto = useCallback((n: OnboardingStep) => {
    sessionStorage.setItem(STEP_KEY, String(n));
    setStep(n);
  }, []);
  /** Resolves whether the guide ended; a failed save leaves it open with `finishError`. */
  const finish = async (completed: boolean): Promise<boolean> => {
    setBusy(true);
    setFinishError(null);
    try {
      await getBridge().onboarding.finish(completed);
      sessionStorage.removeItem(STEP_KEY);
      setDone(true);
      return true;
    } catch (e) {
      setFinishError(explain(e).text);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const current = characters?.find((c) => c.active) ?? null;
  const desk: Desk =
    switching ? 'appearing'
      : current?.renderEnabled === false ? 'text'
      : !runtime || !current ? 'unread'
      : runtime.visibility.hidden ? 'hidden'
      : RUNTIME_DOWN.has(runtime.processes.avatar.state) ? 'offline'
      : renderedCharacter(runtime) === current.id ? 'here' : 'appearing';
  return {
    step, goto, done, busy, finishError, finish, elsewhere, characters, rosterError, current, readCharacters, pick, desk,
    importPackage: () => packages.start(),
    /** The shell's file picker is not back yet: its key waits. */
    packagePicking: packages.picking !== null,
    packageDialog: packages.node,
    /** The desktop's hot keys by settings id (`hk_quick`); empty until the desktop reports. */
    hotkeys: state?.hotkeys ?? {},
  };
}
