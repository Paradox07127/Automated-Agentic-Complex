import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { componentsBody } from '../../src/mock/components';
import type { MockRoute } from '../../src/mock/types';
import { MocapServiceLine, useComponents } from '../../src/pages/settings/groups/Components';
import { SettingsPage } from '../../src/pages/settings/Page';
import { SetRow } from '../../src/pages/settings/SetRow';
import { SRow, SRowFoot, SRowFootScope } from '../../src/ui';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';
import { SettingsHost } from './settingsHarness';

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

  it('asks on the same white card on 画面 before it puts the changed rows back', async () => {
    pluginsOn();
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    await mount('&group=render');
    fireEvent.click(await screen.findByRole('switch', { name: '自动近景切换' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: '自动近景切换' }).getAttribute('aria-checked')).toBe('true'));
    fireEvent.click(screen.getByRole('button', { name: '恢复这一页的默认值' }));
    const card = await screen.findByRole('dialog');
    expect(card.textContent).toContain('自动近景切换');
    expect(screen.getByRole('switch', { name: '自动近景切换' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(within(card).getByRole('button', { name: '恢复默认' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: '自动近景切换' }).getAttribute('aria-checked')).toBe('false'));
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

  it('updates under the pointer, stays while focused and clears on blur', () => {
    const { rerender } = render(scoped('运行中'));
    const row = document.getElementById('set-test')!;
    fireEvent.mouseEnter(row);
    expect(line()).toContain('运行中');
    rerender(scoped('已完成'));
    expect(line()).toContain('已完成');
    const button = within(row).getByRole('button');
    act(() => button.focus());
    fireEvent.mouseLeave(row);
    expect(line()).toContain('已完成');
    act(() => button.blur());
    expect(line()).not.toContain('已完成');
  });

  it('goes back to the focused row when the pointer leaves another row', () => {
    render(
      <SRowFootScope>
        <SRow id="a" title="行甲" desc="甲的说明" control={<button type="button">甲</button>} />
        <SRow id="b" title="行乙" desc="乙的说明" control={<button type="button">乙</button>} />
        <SRowFoot />
      </SRowFootScope>,
    );
    act(() => screen.getByRole('button', { name: '甲' }).focus());
    expect(line()).toContain('甲的说明');
    const b = document.getElementById('set-b')!;
    fireEvent.mouseEnter(b);
    expect(line()).toContain('乙的说明');
    fireEvent.mouseLeave(b);
    expect(line()).toContain('行甲');
  });
});

describe('a settings row on the page with a warning', () => {
  it('keeps the mocap service row\'s reason it cannot install in the row; a warning that follows a switch stays in the foot line', async () => {
    const body = componentsBody();
    const routes: MockRoute[] = [{ method: 'GET', path: '/components', handler: () => ({ status: 200, body: { ...body, available: body.available.filter((e) => e.id !== 'service.mocap') } }) }];
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
    function Mocap() {
      return <MocapServiceLine c={useComponents()} />;
    }
    render(
      <SettingsHost foot>
        <SRowFootScope>
          <Mocap />
          <SetRow id="flip" title="审批" desc="上述四项工具将直接执行" descTone="attention" control={null} />
          <SRowFoot />
        </SRowFootScope>
      </SettingsHost>,
    );
    expect((await screen.findByText(/内置组件还没有发布适合这台电脑的版本/)).className).not.toMatch(/vh/);
    expect(screen.getByText('上述四项工具将直接执行').className).toMatch(/vh/);
  });
});
