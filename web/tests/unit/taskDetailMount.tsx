// Renders one task's detail as the tasks page draws it, over a view built from `base`; the desk's actions are real.
import { QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { vi } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import type { Task } from '../../src/domain';
import { NOW } from '../../src/mock/fixtures';
import { createTasksActions, type ActionDeps } from '../../src/pages/tasks/actions';
import { deriveView, emptyLocal, type TasksView } from '../../src/pages/tasks/model';
import { TaskDetail } from '../../src/pages/tasks/TaskDetail';
import type { TaskDesk } from '../../src/pages/tasks/useTaskDesk';
import type { TasksBase } from '../../src/pages/tasks/useTasksData';

/** Action deps over `view` whose callbacks are all spies. */
export function actionDeps(view: TasksView) {
  const deps = { view, setLocal: vi.fn(), push: vi.fn(), order: view.pending.map((p) => p.id), select: vi.fn(), failCode: null, setDecideFail: vi.fn(), setBusy: vi.fn(), askStop: vi.fn(), retrySteps: vi.fn(), reload: vi.fn(), now: () => NOW, nativeOff: vi.fn() };
  return deps satisfies ActionDeps;
}

/** `task`'s detail over a ready `view`. */
export function mountDetailIn(view: TasksView, task: Task) {
  const deps = actionDeps(view);
  const desk = { view, actions: createTasksActions(deps), receipt: vi.fn(), kernel: { data: '默认内核' }, now: NOW, push: deps.push, retry: 0, busy: false, decideFail: null, nativeOff: {} } as unknown as TaskDesk;
  const client = createQueryClient();
  const r = render(
    <QueryClientProvider client={client}>
      <TaskDetail task={task} desk={desk} who="示例甲" convTitle={() => null} onGoChat={() => {}} note={false} onNote={() => {}} />
    </QueryClientProvider>,
  );
  return { ...r, deps };
}

export function mountTaskDetail(task: Task, base: Partial<TasksBase> = {}, local = emptyLocal()) {
  const view = deriveView({ tasks: [task], deliveries: [], sessions: [], approvals: [], questions: [], goals: [], activeRuns: {}, roleMissing: false, ...base }, local);
  return mountDetailIn(view, view.tasks.find((t) => t.id === task.id) ?? task);
}
