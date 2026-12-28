import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DiagMoodResponse } from '../../src/bridge/agentd-routes.generated';
import { createQueryClient } from '../../src/data/queryClient';
import { MoodPanel } from '../../src/pages/diag/MoodPanel';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

const show = (body?: DiagMoodResponse) => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, ...(body && { routes: [{ method: 'GET', path: '/diag/mood', handler: () => ({ status: 200, body }) }] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <MoodPanel />
    </QueryClientProvider>,
  );
};

it('shows her mood now, its changes with their cause, and what has not shown for a week', async () => {
  show();
  const [first, , , last] = within(await screen.findByRole('table', { name: '最近的变化' })).getAllByRole('row').slice(1);
  expect([first, last].map((r) => within(r!).getAllByRole('cell').slice(1, 3).map((c) => c.textContent))).toEqual([['平静 → 心情不错', '对话'], ['来劲 → 平静', '时间过去']]);
  expect(within(screen.getByRole('table', { name: '近 7 天没有出现' })).getAllByRole('row').map((r) => r.textContent)).toEqual(['心情低落、懒洋洋', '动作戒备', '主动发言久坐提醒、重复事项']);
});

it('says that it is off, without numbers', async () => {
  show({ on: false, word: 'normal', numbers: null, changes: [], unseen: { moods: [], acts: [], lines: [] } });
  expect(await screen.findByText('已关闭')).toBeTruthy();
  expect(screen.queryByRole('table')).toBeNull();
});
