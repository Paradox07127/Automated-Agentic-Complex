import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { useSettingsModel } from '../../src/pages/settings/model';
import { SettingsPage } from '../../src/pages/settings/Page';
import { SettingsOverlays } from '../../src/pages/settings/SettingsOverlays';
import type { ConfirmSpec } from '../../src/shell/feedback';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

async function mount(search: string, flags = 'still=1&') {
  window.location.hash = `#/settings?${search}`;
  await pluginsSaved();
  const root = createRootRoute({ component: SettingsPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?${flags}${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

afterEach(() => {
  cleanup();
  window.location.hash = '';
  delete window.agenticComplex;
});

describe('states and navigation', () => {
  it('error: a config.json group says the read failed and stays read-only; agentd groups are unaffected', async () => {
    const bridge = createFakeBridge({ surface: 'main' });
    window.agenticComplex = { ...bridge, settings: { ...bridge.settings, read: () => Promise.reject(new Error('config_unreadable')) } };
    await mount('&group=privacy');
    // Shown once above the group; disabled switches keep it as their hidden description.
    expect((await screen.findAllByText('读取设置失败，这一组暂不能修改')).filter((el) => !el.closest('[hidden]'))).toHaveLength(1);
    expect(screen.getByRole('region', { name: '外发总览' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: '发送前脱敏敏感信息' }).getAttribute('aria-disabled')).toBe('true');
    cleanup();
    await mount('&group=kernel');
    expect(await screen.findByRole('region', { name: '当前 AI 引擎' })).toBeTruthy();
    expect(screen.queryByText(/读取设置失败/)).toBeNull();
  });

  it('opens the fold of the row a link names each time, at full height before it scrolls to that row', async () => {
    const router = await mount('&group=keys', '');
    const fold = await screen.findByRole('button', { name: /^主窗口内/ });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const landed: (string | null)[] = [];
    Element.prototype.scrollIntoView = function () {
      landed.push(`${this.id} ${this.closest('[data-at-once]') ? 'open' : 'opening'}`);
    };
    try {
      for (let i = 0; i < 2; i++) {
        await act(async () => void router.history.push('/?group=keys&item=hk_main'));
        await act(() => vi.advanceTimersByTimeAsync(2000));
        expect(landed.splice(0)).toContain('set-hk_main open');
        fireEvent.click(fold);
        expect(document.getElementById('set-hk_main')).toBeNull();
      }
    } finally {
      vi.useRealTimers();
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it('opens the fold of the row a link names also when the settings take longer to read than its highlight lasts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const fake = createFakeBridge({ surface: 'main' });
      let read!: () => void;
      const late = new Promise<void>((r) => (read = r));
      window.agenticComplex = { ...fake, settings: { ...fake.settings, read: () => late.then(() => fake.settings.read()) } };
      await mount('&group=keys&item=hk_main', '');
      await act(() => vi.advanceTimersByTimeAsync(2500));
      expect(document.getElementById('set-hk_main')).toBeNull();
      await act(async () => read());
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(document.getElementById('set-hk_main')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a confirm open while its action runs, and its end closes only that confirm', async () => {
    let finish!: () => void;
    const fake = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = { ...fake, settings: { ...fake.settings, wipeLocalData: () => new Promise<void>((r) => (finish = r)) } };
    await mount('&group=privacy');
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: '删除全部' })));
    const paper = () => screen.queryByRole('alertdialog');
    await act(async () => fireEvent.click(within(paper()!).getByRole('button', { name: '删除全部' })));
    expect(within(paper()!).getByRole('button', { name: '删除全部' }).getAttribute('aria-busy')).toBe('true');
    await act(async () => void fireEvent.keyDown(document.body, { key: 'Escape' }));
    await act(async () => void fireEvent.mouseDown(document.querySelector('[data-stub="Dialog"]')!));
    await act(async () => fireEvent.click(within(paper()!).getByRole('button', { name: '取消' })));
    expect(paper()?.textContent).toContain('删除所有本地数据？');
    await act(async () => finish());
    expect(paper()).toBeNull();
  });

  it('closes a confirm whose action failed, says why, and leaves the page usable', async () => {
    const spec: ConfirmSpec = { title: '移除？', confirmLabel: '移除', onConfirm: () => Promise.reject({ code: 'failed' }) };
    function Host() {
      const model = useSettingsModel({});
      return (
        <>
          <button type="button" onClick={() => model.ask(spec)}>打开</button>
          <SettingsOverlays model={model} />
          <ToastHost />
        </>
      );
    }
    render(<QueryClientProvider client={createQueryClient()}><Host /></QueryClientProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开' }));
    expect(document.activeElement?.textContent).toContain('取消');
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '移除' })));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('未能完成「移除」');
    fireEvent.click(screen.getByRole('button', { name: '打开' }));
    expect(screen.getByRole('dialog', { name: '移除？' })).toBeTruthy();
  });
});
