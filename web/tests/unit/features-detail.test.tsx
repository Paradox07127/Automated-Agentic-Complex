import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatClock } from '../../../protocol/ui-bridge/time.mts';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import i18n from '../../src/i18n';
import { FeaturesPage } from '../../src/pages/features/Page';
import { sendsOf } from '../../src/pages/settings/Band';
import { getPlugins, pluginKey, setPlugins } from '../../src/shell/plugins';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

async function mount(search: string) {
  await pluginsSaved();
  const router = createRouter({ routeTree: createRootRoute({ component: FeaturesPage }), history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const savedVals = async () => (await window.agenticComplex!.settings.read()).saved;

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  window.location.hash = '';
});

describe('a plug-in\'s details', () => {
  it('asks before turning Screen Awareness off, says its records stay, and leads to clearing them first', async () => {
    pluginsOn('screen_awareness');
    await mount('&item=plugins.screen_awareness');
    const panel = await screen.findByRole('complementary');
    const turnOff = async () => {
      await act(async () => void fireEvent.click(await within(panel).findByRole('button', { name: '关闭' })));
      return screen.findByRole('dialog');
    };
    const asked = await turnOff();
    expect(asked.textContent).toContain(i18n.t('settings:awarenessOff.note'));
    expect((await savedVals())[pluginKey('screen_awareness')]).toBe(true);
    await act(async () => void fireEvent.click(within(asked).getByRole('button', { name: i18n.t('settings:awarenessOff.clear') })));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.querySelector('[data-row="delrecent"]')?.getAttribute('data-sel')).toBe('true'));
    expect((await savedVals())[pluginKey('screen_awareness')]).toBe(true);
    await act(async () => void fireEvent.click(within(await turnOff()).getByRole('button', { name: i18n.t('settings:awarenessOff.confirm') })));
    await waitFor(async () => expect((await savedVals())[pluginKey('screen_awareness')]).toBe(false));
  });
});

it('says what else stops before a feature is turned off', async () => {
  pluginsOn('light_ai', 'harness_bridge', 'personal_agent');
  await mount('&item=plugins.light_ai');
  const panel = await screen.findByRole('complementary');
  await within(panel).findByText(/^关闭后，.*派发任务与定时任务.*也将同步停用。$/);
});

describe('Screen Awareness\'s records while it is off', () => {
  const clearOff = async (incomplete: boolean) => {
    const real = window.agenticComplex!.agentd.request;
    const sent = vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation((method, path, body) =>
      method === 'DELETE' && incomplete ? Promise.resolve({ status: 500, body: { error: 'delete_incomplete' }, error: { code: 'delete_incomplete' } }) : real(method, path, body),
    );
    setPlugins({ [pluginKey('screen_awareness')]: false });
    await pluginsSaved();
    render(<ToastHost />);
    await mount('&item=plugins.screen_awareness');
    const row = await within(await screen.findByRole('complementary')).findByRole('group', { name: '清除最近观察记录' });
    fireEvent.click(within(row).getByRole('button', { name: '15 分钟' }));
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '删除' })));
    await waitFor(() => expect(sent).toHaveBeenCalledWith('DELETE', '/observation?range=15m', undefined, undefined));
  };

  it('clears the recent observations from its details without turning it on', async () => {
    await clearOff(false);
    expect(await screen.findByText(/^已删除最近 15 分钟/)).toBeTruthy();
    expect(getPlugins().screen_awareness).toBe(false);
  });

  it('says a clear that did not finish failed, why, and what to do', async () => {
    await clearOff(true);
    expect(await screen.findByText(i18n.t('settingsGroups:data.deleteFailed', { error: i18n.t('settingsGroups:data.incomplete') }))).toBeTruthy();
  });
});

describe('Screen Awareness\'s pause in its details', () => {
  it('pauses observing for an hour beside 关闭, then says until when and resumes it', async () => {
    const end = Date.now() + 60 * 60_000;
    const real = window.agenticComplex!.agentd.request;
    const sent = vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation((method, path, body) =>
      path === '/observation/paused'
        ? Promise.resolve({ status: 200, body: { paused_until: (body as { minutes: number }).minutes ? new Date(end).toISOString() : null } })
        : real(method, path, body),
    );
    pluginsOn('screen_awareness');
    await mount('&item=plugins.screen_awareness');
    const panel = await screen.findByRole('complementary');
    within(panel).getByRole('button', { name: '关闭' });
    await act(async () => void fireEvent.click(await within(panel).findByRole('button', { name: i18n.t('settings:featureBoard.observePause') })));
    expect(sent).toHaveBeenCalledWith('PUT', '/observation/paused', { minutes: 60 }, undefined);
    const resume = await within(panel).findByRole('button', { name: i18n.t('settings:featureBoard.observeResume', { time: formatClock(end) }) });
    await act(async () => void fireEvent.click(resume));
    expect(sent).toHaveBeenCalledWith('PUT', '/observation/paused', { minutes: 0 }, undefined);
    await within(panel).findByRole('button', { name: i18n.t('settings:featureBoard.observePause') });
  });
});

describe('what a feature sends out', () => {
  it('counts the front window Read My Screen hands the model, whatever Screen Awareness\'s own window-text switch says', () => {
    const off = (k: string) => (['wintext', 'shot', 'web', 'typing', 'actions', 'bgshot'].includes(k) ? false : k === 'grain' ? 'status' : undefined);
    expect(sendsOf('screen_reading', off)).toEqual([i18n.t('settings:outbound.wintext')]);
    // The activity summary goes with every turn while Screen Awareness is on; no finer switch holds it back.
    expect(sendsOf('screen_awareness', off)).toEqual([i18n.t('settings:feature.outbound.activity')]);
    expect(sendsOf('screen_awareness', (k) => (k === 'actions' ? true : off(k))))
      .toEqual([i18n.t('settings:feature.outbound.activity'), i18n.t('settings:feature.outbound.actions')]);
  });
});
