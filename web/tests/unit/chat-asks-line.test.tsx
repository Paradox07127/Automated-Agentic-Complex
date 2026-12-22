// Chat: the one line for a topic's waiting requests opens 任务 with the first of them selected.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { Message, Question } from '../../src/domain';
import { MessageList } from '../../src/pages/chat/MessageList';
import { navRoute } from '../../src/shell/nav';

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

const T = 1_700_000_000_000;

const ask = (id: string, job_id: string | null): Question => ({
  id,
  kind: 'question',
  task_id: job_id ? `job:${job_id}` : null,
  title: '要忘掉「周五去看牙」吗？',
  source: '管理员审批',
  since: T,
  revision: 1,
  interaction_kind: 'approval',
  state: 'pending',
  questions: [{ id: 'q1', question: '要忘掉「周五去看牙」吗？', options: [] }],
  run_id: 'run-1',
  job_id,
  generation: 1,
  expires_at: null,
  conversation_id: 'c1',
  seconds_left: null,
});

const list = (requests: Question[]) =>
  render(
    <MessageList
      messages={[{ kind: 'me', at: T, text: '忘掉周五去看牙这件事' }, ...requests.map((r, i) => ({ kind: 'question' as const, question_id: r.id, at: T + 1 + i }))] as Message[]}
      requests={requests}
      roleName="乙乙"
      now={T + 10}
      memsOf={() => ({ mems: [], learned: [] })}
    />,
  );

it.each([
  ['a chat turn, by itself', null, 'req-1'],
  ['a task, by the task holding it', 'j7', 'job:j7'],
])('a click on the line of a request from %s selects it on 任务', (_from, job, sel) => {
  list([ask('req-1', job), ask('req-2', null)]);
  fireEvent.click(screen.getByRole('button', { name: /等你回答 2 件/ }));
  expect(window.location.hash).toBe(`#${navRoute({ page: 'tasks', sel })}`);
});
