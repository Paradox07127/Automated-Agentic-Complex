import { create } from 'zustand';
import { getBridge } from '../../bridge';
import type { ImportState } from '../../../../protocol/ui-bridge/motion.mts';

/** The model conversion this window started, until it ends; `stopping`: 取消导入 was pressed. It outlives the page that started it. */
export const useConversion = create<{ task: string | null; stopping: boolean }>(() => ({ task: null, stopping: false }));

export function cancelConversion(): void {
  const { task, stopping } = useConversion.getState();
  if (task === null || stopping) return;
  useConversion.setState({ stopping: true });
  const failed = () => useConversion.setState({ stopping: false });
  void getBridge().character.import({ step: 'cancel', task }).then(({ ok }) => ok || failed(), failed);
}

/** Whether the import running now has reached the library, which no cancel undoes. */
export const installing = (s: ImportState) => s.stage === 'publish' || s.stage === 'reload';
