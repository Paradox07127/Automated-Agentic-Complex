// Renders one task's detail as the tasks page draws it, over a view built from `base`; the desk's actions are real.
import { QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { vi } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import type { TasksBase } from '../../src/data/tasksBase';
import type { Task } from '../../src/domain';
import { NOW } from '../../src/mock/fixtures';
import { createTasksActions, type ActionDeps } from '../../src/pages/tasks/actions';
import { deriveView, emptyLocal } from '../../src/pages/tasks/model';
import { TaskDetail, type TaskDetailProps } from '../../src/pages/tasks/TaskDetail';
import type { TaskDesk } from '../../src/pages/tasks/useTaskDesk';
import { ToastHost } from '../../src/shell/toast';

/** `task`'s detail over `base`; `props` as the page passes them. */
export function mountTaskDetail(task: Task, base: Partial<TasksBase> = {}, props: Partial<TaskDetailProps> = {}) {
  const view = deriveView({ tasks: [task], deliveries: [], sessions: [], approvals: [], questions: [], activeRuns: {}, roleMissing: false, ...base }, emptyLocal());
  const deps = { view, setLocal: vi.fn(), order: [], selected: () => null, select: vi.fn(), setDecideFail: vi.fn(), setBusy: vi.fn(), reload: vi.fn() } satisfies ActionDeps;
  const desk = { view, actions: createTasksActions(deps), receipt: vi.fn(), kernel: { data: '默认内核' }, now: NOW, busy: false, decideFailFor: () => null } as unknown as TaskDesk;
  render(
    <QueryClientProvider client={createQueryClient()}>
      <ToastHost />
      <TaskDetail task={task} desk={desk} who="示例甲" convTitle={() => null} note={false} onNote={() => {}} reject={false} onReject={() => {}} {...props} />
    </QueryClientProvider>,
  );
  return deps;
}
