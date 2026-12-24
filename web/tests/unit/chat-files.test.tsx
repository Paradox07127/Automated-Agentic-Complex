import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { AgentdResponse } from '../../src/bridge/protocol';
import { pick, TASKS } from '../../src/mock/fixtures';
import { C1_TURNS } from '../../src/mock/fixtures/chatDemo';
import { C1, T1 } from '../../src/mock/fixtures/ids';
import { WIRE_WORK } from '../../src/mock/fixtures/wire/work';
import { chatBridge, mountChat } from './chatPage';

const [REPORT] = pick(TASKS, T1).files;
const list = (thread: HTMLElement) => within(thread).getByRole('list', { name: '产物' });
const report = (thread: HTMLElement) => within(list(thread)).getByRole('button', { name: REPORT!.name });

it('a file under her reply opens and is marked opened in its work, not in a later one that wrote it again; one that is gone says so and is not', async () => {
  const artifact = vi.fn<(path: string) => Promise<'opened' | 'shown'>>().mockRejectedValueOnce({ code: 'failed', detail: '文件可能已被移动、删除或替换' }).mockResolvedValue('opened');
  const later = { ...WIRE_WORK.find((w) => w.id === T1)!, id: 'later' };
  const wrote = { method: 'GET' as const, path: '/work', handler: (): AgentdResponse<unknown> => ({ status: 200, body: { work: [{ ...later, files: later.files.map((f) => ({ ...f, run_id: 'later' })) }, ...WIRE_WORK], next_cursor: null } }) };
  const { calls } = chatBridge([wrote], (base) => ({ open: { ...base.open, artifact } }));
  const writes = () => calls.filter((c) => c.method === 'POST' && c.path.endsWith('/opened'));
  const thread = await mountChat();
  fireEvent.click(report(thread));
  expect(await screen.findByText('文件可能已被移动、删除或替换')).toBeTruthy();
  expect(report(thread).getAttribute('aria-description')).toBe('文件可能已被移动、删除或替换');
  expect(writes()).toEqual([]);
  fireEvent.click(report(thread));
  await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: `/work/${T1}/opened`, body: { path: REPORT!.path } }]));
  expect(artifact).toHaveBeenLastCalledWith(REPORT!.absolute_path);
  expect(report(thread).getAttribute('aria-description')).toBeNull();
});

it('恢复至 v1 under a reply writes it back and shows the new version; files taken back leave the reply', async () => {
  let turns = C1_TURNS;
  const { of, emit } = chatBridge([
    { method: 'GET', path: '/conversations/:id/turns', handler: ({ params }): AgentdResponse<unknown> => ({ status: 200, body: { turns: params.id === C1 ? turns : [], before: null, running: [] } }) },
    { method: 'POST', path: '/agent/artifacts/revert', handler: () => {
      turns = turns.map((t) => (t.files ? { ...t, files: t.files.map((f) => (f.path === REPORT!.path ? { ...f, version: 3 } : f)) } : t));
      return { status: 200, body: {} };
    } },
  ]);
  const thread = await mountChat();
  fireEvent.contextMenu(report(thread));
  fireEvent.click(screen.getByRole('menuitem', { name: '恢复至 v1' }));
  fireEvent.click(within(await screen.findByRole('dialog', { name: /恢复至 v1/ })).getByRole('button', { name: '恢复版本' }));
  await screen.findByText(/现为 v3/);
  expect(of('POST', '/agent/artifacts/revert')).toEqual([{ run_id: REPORT!.run_id, path: REPORT!.path }]);
  fireEvent.contextMenu(report(thread));
  expect(await screen.findByRole('menuitem', { name: '恢复至 v2' })).toBeTruthy();
  turns = turns.map(({ files: _, ...t }) => t);
  await act(async () => emit('work', { id: null, state: null, run_id: null, conversation_id: null }));
  await waitFor(() => expect(within(thread).queryByRole('list', { name: '产物' })).toBeNull());
});
