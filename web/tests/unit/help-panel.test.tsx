import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { HelpPanel } from '../../src/features/help/HelpPanel';
import { navRoute } from '../../src/shell/nav';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
});

it('opens on the article asked for; an app: link in it closes the window and goes there', () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <HelpPanel page="chat" initialDetail={{ entryId: 'voice' }} />
    </QueryClientProvider>,
  );
  fireEvent.click(within(screen.getByRole('dialog', { name: '公告' })).getByRole('button', { name: '语音音量' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(window.location.hash).toBe(`#${navRoute({ page: 'features', item: 'voice_volume' })}`);
});
