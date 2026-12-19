// The main pages switch their text with the display language while they stay open: home, settings, tasks, the daily report
// and first-time setup each show a word of their own table in zh-Hans, then en, then ja.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import i18n, { language, tKey } from '../../src/i18n';
import { HomePage } from '../../src/pages/home/Page';
import { OnboardingPage } from '../../src/pages/onboarding/Page';
import { OverviewGate } from '../../src/pages/overview/Gate';
import { SettingsPage } from '../../src/pages/settings/Page';
import { TasksGate } from '../../src/pages/tasks/Gate';
import { LanguageRoot } from '../../src/shell/LanguageRoot';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

afterEach(async () => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  await act(() => i18n.changeLanguage('zh-Hans'));
  document.documentElement.lang = 'zh-CN';
});

async function mount(Page: RouteComponent, search: string, surface: 'main' | 'onboarding') {
  window.agenticComplex = createFakeBridge({ surface, still: true });
  pluginsOn();
  await pluginsSaved();
  const root = createRootRoute({ component: Page });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <LanguageRoot>
        <RouterProvider router={router} />
      </LanguageRoot>
    </QueryClientProvider>,
  );
}

/** The word shows as text or as an element's accessible name. */
const shows = (word: string) =>
  document.body.textContent!.includes(word) || [...document.querySelectorAll('[aria-label],[title]')].some((e) => [e.getAttribute('aria-label'), e.getAttribute('title')].includes(word));

const SCREENS: ReadonlyArray<readonly [string, RouteComponent, string, string, ('main' | 'onboarding')?]> = [
  ['home', HomePage, '', 'common:actions.quitAgenticComplex'],
  ['settings', SettingsPage, '&group=general', 'settingsItems:items.ui_language'],
  ['tasks', TasksGate, '', 'tasks:page.tabs.sched'],
  ['overview', OverviewGate, '', 'overview:stats.range.label'],
  ['onboarding', OnboardingPage, '', 'onboarding:steps.char.title', 'onboarding'],
];

describe('key screens follow the display language without a reload', () => {
  for (const [name, Page, search, key, surface = 'main'] of SCREENS) {
    it(name, async () => {
      await mount(Page, search, surface);
      for (const [lng, html] of [['zh-Hans', 'zh-CN'], ['en', 'en'], ['ja', 'ja']] as const) {
        await act(async () => {
          document.documentElement.lang = html;
          await new Promise((r) => setTimeout(r, 0));
        });
        // A language other than the start one loads before the page switches to it.
        await waitFor(() => expect(language()).toBe(lng));
        const word = tKey(key, { lng });
        await waitFor(() => expect(shows(word), `${name} ${lng}: ${word}`).toBe(true), { timeout: 3000 });
      }
      expect(shows(tKey(key, { lng: 'zh-Hans' })), `${name}: no zh-Hans word left`).toBe(false);
    });
  }
});
