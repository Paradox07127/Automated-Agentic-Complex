import { useRef, useState } from 'react';
import type { FailureComponent } from '../../../../protocol/errors/errors.generated.ts';
import { getBridge, type BridgeError, type CharacterSwitchResult } from '../../bridge';
import type { CharacterProfile } from '../../domain';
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
const REFUSED: Record<string, string> = { not_implemented: '这个版本还不能从这里切换角色', unavailable: '角色还没连上' };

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
        const reason = REFUSED[failure.code] ?? failureLine(failure, 'shell');
        setState({ phase: 'failed', target, stage: null, reason, failure, component: 'shell' });
      });
  };

  const confirm = (target: CharacterProfile, note: string) =>
    o.ask({ title: `切换至 ${target.name}？`, note, confirmLabel: '切换', cancelLabel: '暂不切换', onConfirm: () => start(target) });

  /** Always confirms; the note names the tasks that keep running while input pauses. */
  const request = (target: CharacterProfile, current: string, currentName = '当前角色') => {
    if (target.id === current || state.phase === 'running') return;
    const swap = current === '' ? `资源加载完成后启用 ${target.name}。`
      : `${currentName} 将先退出桌面显示，资源加载完成后显示 ${target.name}。切换期间约 2 秒暂不接收输入。`;
    const n = ++asked.current;
    o.runningTasks().then(
      (tasks) => n === asked.current && confirm(target, tasks.length === 0 ? swap : `${swap}当前有 ${tasks.length} 个任务正在运行（${tasks.map((t) => t.title).join('、')}），任务不会中断。`),
      () => n === asked.current && confirm(target, `${swap}未能读取任务列表。`),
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
