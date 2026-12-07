import { useRef, useState } from 'react';
import type { FailureComponent } from '../../../../protocol/errors/errors.generated.ts';
import { getBridge, type BridgeError, type CharacterSwitchResult } from '../../bridge';
import type { CharacterProfile } from '../../domain';
import i18next from '../../i18n';
import { failureLine, parseFailure, type Failure } from '../../domain/errorText';
import { SWITCH_STAGES } from '../../features/character/tables';

export type SwitchState =
  | { phase: 'idle' }
  | { phase: 'running'; target: CharacterProfile }
  /** `stage` indexes SWITCH_STAGES; null when the shell did not get as far as a stage. `reason` is `failure` in one line;
   *  `component` is the part a code the table lacks is put down to; both are absent in a state a demo opens. */
  | { phase: 'failed'; target: CharacterProfile; stage: number | null; reason: string; failure?: Failure; component?: FailureComponent };

export interface SwitchOptions {
  initial: SwitchState;
  /** Non-external tasks still running: switching pauses input, so ask first. */
  runningTasks: () => Promise<ReadonlyArray<{ title: string }>>;
  ask: (spec: { title: string; note: string; confirmLabel: string; cancelLabel: string; onConfirm: () => void }) => void;
  onDone: (target: CharacterProfile) => void;
}

/** Bridge refusals the failure table has no code for. */
const REFUSED = ['not_implemented', 'unavailable'] as const;
const refused = (code: string) =>
  (REFUSED as readonly string[]).includes(code) ? i18next.t(`character:switch.refused.${code as (typeof REFUSED)[number]}`) : undefined;

/** prepare and commit are agentd's steps, avatar the renderer's. */
const STAGE_PART: Record<Extract<CharacterSwitchResult, { ok: false }>['stage'], FailureComponent> = { prepare: 'agentd', avatar: 'renderer', commit: 'agentd' };

/** Switch flow: confirm, call the shell's switch, stop at the stage it names, retry the same target. */
export function useSwitch(o: SwitchOptions) {
  const [state, setState] = useState<SwitchState>(o.initial);
  // Only the last head clicked gets its confirm; an earlier task read that answers later is dropped.
  const asked = useRef(0);

  const start = (target: CharacterProfile) => {
    // A head's task read still out would open its confirm during this run.
    asked.current++;
    setState({ phase: 'running', target });
    getBridge()
      .character.switchTo(target.id)
      .then((r) => {
        if (r.ok) {
          setState({ phase: 'idle' });
          return o.onDone(target);
        }
        const failure = { ...parseFailure(r.reason), ...(r.detail ? { detail: r.detail } : {}) };
        const component = STAGE_PART[r.stage] ?? 'renderer';
        setState({ phase: 'failed', target, stage: SWITCH_STAGES.indexOf(r.stage), reason: failureLine(failure, component), failure, component });
      })
      .catch((e: unknown) => {
        const err = (e ?? {}) as Partial<BridgeError>;
        const failure = { code: err.code ?? '', ...(err.detail ? { detail: err.detail } : {}) };
        const reason = refused(failure.code) ?? failureLine(failure, 'shell');
        setState({ phase: 'failed', target, stage: null, reason, failure, component: 'shell' });
      });
  };

  const confirm = (target: CharacterProfile, note: string) =>
    o.ask({
      title: i18next.t('character:switch.title', { name: target.name }),
      note,
      confirmLabel: i18next.t('character:switch.confirm'),
      cancelLabel: i18next.t('character:switch.cancel'),
      onConfirm: () => start(target),
    });

  /** Always confirms; the note names the tasks that keep running while input pauses. */
  const request = (target: CharacterProfile, current: string, currentName: string = i18next.t('character:switch.currentName')) => {
    if (target.id === current || state.phase === 'running') return;
    const swap = current === '' ? i18next.t('character:switch.first', { name: target.name })
      : i18next.t('character:switch.swap', { current: currentName, name: target.name });
    const n = ++asked.current;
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
    /** 「重试」 runs the same switch again. */
    retry: () => state.phase === 'failed' && start(state.target),
    dismiss: () => setState({ phase: 'idle' }),
    /** Opens a URL demo state directly. */
    set: setState,
  };
}
