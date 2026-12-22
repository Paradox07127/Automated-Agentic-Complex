import { create } from 'zustand';
import { getBridge } from '../../bridge';
import type { ImportState } from '../../../../protocol/ui-bridge/motion.mts';

/** The window's one import flow: `busy` while it imports. It outlives the page that started it. */
export const importFlow = { busy: false };

/** The model conversion this window started, until it ends; `stopping`: 取消导入 was pressed; `run` counts them. It outlives the page
 *  that started it. */
export const useConversion = create<{ task: string | null; stopping: boolean; run: number }>(() => ({ task: null, stopping: false, run: 0 }));

/** Sets the state only while `run` is still the one it tells of. */
const setOf = (run: number, to: { task?: null; stopping: boolean }) => useConversion.setState((s) => (s.run === run ? to : s));

/** `start` as the conversion of `task`, which 取消导入 reaches until it ends. */
export function converting<T>(task: string, start: () => Promise<T>): Promise<T> {
  const run = useConversion.getState().run + 1;
  useConversion.setState({ task, stopping: false, run });
  return start().finally(() => setOf(run, { task: null, stopping: false }));
}

export function cancelConversion(): void {
  const { task, stopping, run } = useConversion.getState();
  if (task === null || stopping) return;
  useConversion.setState({ stopping: true });
  const failed = () => setOf(run, { stopping: false });
  void getBridge().character.import({ step: 'cancel', task }).then(({ ok }) => ok || failed(), failed);
}

/** Whether the import running now has reached the library, which no cancel undoes. */
export const installing = (s: ImportState) => s.stage === 'publish' || s.stage === 'reload';
