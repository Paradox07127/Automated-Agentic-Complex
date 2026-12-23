import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { CmdPalette } from '../../src/shell/CmdPalette';
import { visibleRoutes } from '../../src/shell/registry';
import { pluginsOn, pluginsReset } from './plugins';
import { WithQuery } from './withQuery';

beforeEach(() => {
  pluginsOn();
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  pluginsReset();
  vi.restoreAllMocks();
});

it('Enter runs the action picked by arrow even after search hits land above it', async () => {
  const bridge = getBridge();
  const real = bridge.agentd.request.bind(bridge.agentd);
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body, headers) => {
    const res = await real(method, path, body, headers);
    if (method !== 'GET' || !path.startsWith('/agent/tasks')) return res;
    await gate;
    const tasks = (res.body as { tasks: Array<{ title: string }> }).tasks;
    return { ...res, body: { tasks: tasks.map((r) => ({ ...r, title: `快速输入 ${r.title}` })) } };
  });
  const quick = vi.spyOn(bridge.app, 'openQuickInput').mockResolvedValue(undefined);
  render(<CmdPalette routes={visibleRoutes(true)} onClose={() => {}} onFlip={() => {}} />, { wrapper: WithQuery });
  const input = screen.getByRole('combobox', { name: '命令' });
  fireEvent.change(input, { target: { value: '快速输入' } });
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'ArrowUp' });
  await act(async () => release());
  await screen.findAllByRole('option', { name: /^快速输入 .*任务/ });
  await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
  expect(quick).toHaveBeenCalled();
});
