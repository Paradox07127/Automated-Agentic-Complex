import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { SettingsPage } from '../../src/pages/settings/Page';
import { SRow, SRowFoot, SRowFootScope } from '../../src/ui';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

async function mount(search: string) {
  await pluginsSaved();
  const root = createRootRoute({ component: SettingsPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1&view=list${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

describe('设置: the foot\'s 恢复这一页的默认值', () => {
  it('lists the page\'s changed rows on a white card and puts them back to their defaults', async () => {
    pluginsOn();
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    await mount('&group=general');
    const name = await screen.findByRole('switch', { name: '换角色时显示名字动画' });
    expect(name.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(name);
    await waitFor(() => expect(screen.getByRole('switch', { name: '换角色时显示名字动画' }).getAttribute('aria-checked')).toBe('false'));
    fireEvent.click(screen.getByRole('button', { name: '恢复这一页的默认值' }));
    const card = await screen.findByRole('dialog');
    expect(card.textContent).toContain('换角色时显示名字动画');
    fireEvent.click(within(card).getByRole('button', { name: '恢复默认' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: '换角色时显示名字动画' }).getAttribute('aria-checked')).toBe('true'));
  });
});

describe('the foot line follows the row it shows', () => {
  const scoped = (desc: string) => (
    <SRowFootScope>
      <SRow id="test" title="测试" desc={desc} control={<button type="button">运行</button>} />
      <SRowFoot />
    </SRowFootScope>
  );
  const line = () => document.querySelector('[data-stub="SRowFoot"]')!.textContent;

  it('shows the pointed row\'s new description when it changes under the pointer', () => {
    const { rerender } = render(scoped('运行中'));
    fireEvent.mouseEnter(document.getElementById('set-test')!);
    expect(line()).toBe('测试运行中');
    rerender(scoped('已完成'));
    expect(line()).toBe('测试已完成');
  });

  it('keeps the focused row\'s description after the pointer passes over and leaves it, and clears it on blur', () => {
    render(scoped('运行中'));
    const r = document.getElementById('set-test')!;
    const button = r.querySelector('button')!;
    act(() => button.focus());
    fireEvent.mouseEnter(r);
    fireEvent.mouseLeave(r);
    expect(line()).toBe('测试运行中');
    act(() => button.blur());
    expect(line()).toBe('');
  });
});
