import { useEffect, useRef, useState } from 'react';
import { getBridge } from '../../bridge';
import type { CharacterProfile } from '../../domain';
import i18next from '../../i18n';
import { switchCharacter, type SwitchFailure } from '../../features/character/switchCharacter';
import { SWITCH_STAGES } from './switchStages';

export type SwitchState =
  | { phase: 'idle' }
  | { phase: 'running'; target: CharacterProfile }
  /** `stage` indexes SWITCH_STAGES. */
  | (Omit<SwitchFailure, 'stage'> & { phase: 'failed'; target: CharacterProfile; stage: number | null });

/** The head a switch goes to: '' for one from the tray, whose target the page does not know, so every head is locked. */
export const pendingHead = (s: SwitchState, switching: boolean): string | null => (s.phase === 'running' ? s.target.id : switching ? '' : null);

interface SwitchOptions {
  runningTasks: () => Promise<ReadonlyArray<{ title: string }>>;
  ask: (spec: { title: string; note: string; confirmLabel: string; cancelLabel: string; onConfirm: () => void; onCancel: () => void }) => void;
  onDone: (target: CharacterProfile) => void;
}

export function useSwitch(o: SwitchOptions) {
  const [state, setState] = useState<SwitchState>({ phase: 'idle' });
  // Only the last head clicked gets its confirm; an earlier task read that answers later is dropped.
  const asked = useRef(0);
  // Her head is clicked and the switch not confirmed: she loads meanwhile, and is released when it is not.
  const prepares = useRef(false);
  const release = () => {
    if (!prepares.current) return;
    prepares.current = false;
    void getBridge().character.prepare(null);
  };
  useEffect(() => release, []);

  const start = (target: CharacterProfile) => {
    // A head's task read still out would open its confirm during this run.
    asked.current++;
    prepares.current = false;
    setState({ phase: 'running', target });
    void switchCharacter(target.id).then((f) => {
      if (f) return setState({ ...f, phase: 'failed', target, stage: f.stage && SWITCH_STAGES.indexOf(f.stage) });
      setState({ phase: 'idle' });
      o.onDone(target);
    });
  };

  const confirm = (target: CharacterProfile, note: string) =>
    o.ask({
      title: i18next.t('character:switch.title', { name: target.name }),
      note,
      confirmLabel: i18next.t('character:switch.confirm'),
      cancelLabel: i18next.t('character:switch.cancel'),
      onConfirm: () => start(target),
      onCancel: release,
    });

  const request = (target: CharacterProfile, current: string, currentName: string) => {
    if (target.id === current || state.phase === 'running') return;
    const swap = current === '' ? i18next.t('character:switch.first', { name: target.name })
      : i18next.t('character:switch.swap', { current: currentName, name: target.name });
    const n = ++asked.current;
    prepares.current = true;
    void getBridge().character.prepare(target.id);
    o.runningTasks().then(
      (tasks) => n === asked.current && confirm(target, tasks.length === 0 ? swap : i18next.t('character:switch.tasks', {
        swap,
        count: tasks.length,
        titles: tasks.map((t) => t.title).join(i18next.t('character:switch.titleJoin')),
      })),
      () => n === asked.current && confirm(target, i18next.t('character:switch.tasksUnread', { swap })),
    );
  };

  return {
    state,
    request,
    retry: () => state.phase === 'failed' && start(state.target),
    dismiss: () => setState({ phase: 'idle' }),
  };
}
