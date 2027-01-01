import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import '../../src/i18n';
import { ReportNotice } from '../../src/shell/ReportNotice';
import { ToastHost } from '../../src/shell/toast';

const saves = vi.hoisted(() => ({ answer: async (): Promise<{ error: string | null; message?: string }> => ({ error: null }) }));
vi.mock('../../src/data/settings', async (load) => ({ ...await load<object>(), writeSettings: () => saves.answer() }));

const told = vi.fn(async () => {});
beforeEach(async () => {
  told.mockClear();
  const bridge = createFakeBridge({ surface: 'main', still: true });
  bridge.app.errorReports = async () => ({ available: true, due: true, sent: [] });
  bridge.app.errorReportsTold = told;
  window.agenticComplex = bridge;
  render(<QueryClientProvider client={new QueryClient()}><ReportNotice /><ToastHost /></QueryClientProvider>);
  await screen.findByRole('dialog');
});

afterEach(cleanup);

it('is not taken as read by Escape', () => {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  expect(told).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toBeTruthy();
});

it('stays, with nothing sent, when "Don’t Send" could not be saved', async () => {
  let refuse = (_: { error: string; message: string }) => {};
  saves.answer = () => new Promise((resolve) => { refuse = resolve; });
  const [off, ok] = screen.getAllByRole('button');
  fireEvent.click(off!);
  await waitFor(() => expect(ok!.getAttribute('aria-disabled')).toBe('true'));
  fireEvent.click(ok!);
  refuse({ error: 'config_write_failed', message: '磁盘已满' });
  await waitFor(() => expect(ok!.getAttribute('aria-disabled')).toBeNull());
  expect(told).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toBeTruthy();
});

it('says in words why the choice was not saved', async () => {
  saves.answer = async () => ({ error: 'config_write_failed', message: '磁盘已满' });
  const [off] = screen.getAllByRole('button');
  fireEvent.click(off!);
  expect(await screen.findByText('没能保存：磁盘已满')).toBeTruthy();
  saves.answer = async () => { throw { code: 'offline' }; };
  fireEvent.click(off!);
  expect(await screen.findByText('没能保存：后台服务未运行')).toBeTruthy();
});

it('goes once "Don’t Send" is saved, also when the shell could not note that it was read', async () => {
  saves.answer = async () => ({ error: null });
  told.mockRejectedValueOnce(new Error('disk full'));
  const shown = screen.queryAllByText(/没能保存/).length;
  fireEvent.click(screen.getAllByRole('button')[0]!);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.queryAllByText(/没能保存/)).toHaveLength(shown);
});
