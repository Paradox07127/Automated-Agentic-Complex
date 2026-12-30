import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import '../../src/i18n';
import { ReportNotice } from '../../src/shell/ReportNotice';

const saves = vi.hoisted(() => ({ answer: async (): Promise<{ error: string | null }> => ({ error: null }) }));
vi.mock('../../src/data/settings', async (load) => ({ ...await load<object>(), writeSettings: () => saves.answer() }));

const told = vi.fn(async () => {});
beforeEach(async () => {
  told.mockClear();
  const bridge = createFakeBridge({ surface: 'main', still: true });
  bridge.app.errorReports = async () => ({ available: true, due: true, sent: [] });
  bridge.app.errorReportsTold = told;
  window.agenticComplex = bridge;
  render(<QueryClientProvider client={new QueryClient()}><ReportNotice /></QueryClientProvider>);
  await screen.findByRole('dialog');
});

afterEach(cleanup);

it('is not taken as read by Escape', () => {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  expect(told).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toBeTruthy();
});

it('stays, with nothing sent, when "Don’t Send" could not be saved', async () => {
  let refuse = (_: { error: string }) => {};
  saves.answer = () => new Promise((resolve) => { refuse = resolve; });
  const [off, ok] = screen.getAllByRole('button');
  fireEvent.click(off!);
  await waitFor(() => expect(ok!.getAttribute('aria-disabled')).toBe('true'));
  fireEvent.click(ok!);
  refuse({ error: 'disk full' });
  await waitFor(() => expect(ok!.getAttribute('aria-disabled')).toBeNull());
  expect(told).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toBeTruthy();
});
