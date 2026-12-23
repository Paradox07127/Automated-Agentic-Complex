import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FACTS_KEY, readMemory, type MemoryView } from '../../src/data/memory';
import { createQueryClient } from '../../src/data/queryClient';
import { isCandidate } from '../../src/pages/memory/model';
import { setPlugins } from '../../src/shell/plugins';
import { HomePage } from '../../src/pages/home/Page';
import { setDevMode } from '../../src/shell/devMode';
import { stubMatchMedia } from './mediaStub';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => {
  localStorage.clear();
  window.location.hash = '';
  pluginsOn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  pluginsReset();
  localStorage.clear();
  window.location.hash = '';
});

function mount(client = createQueryClient()) {
  const root = createRootRoute({ component: HomePage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return screen.findByRole('group', { name: '工具' });
}

const slot = (b: HTMLElement) => b.closest<HTMLElement>('[data-stub="WatchKey"]')!;
const top = (b: HTMLElement) => parseFloat(slot(b).style.top);
const key = (list: HTMLElement, name: string) => within(list).getByRole('button', { name });
const query = () => new URLSearchParams(window.location.hash.split('?')[1]);

describe('home right list', () => {
  // Reduced motion: no fling or spring, so each step lands at once.
  beforeEach(() => stubMatchMedia(new Set(['(prefers-reduced-motion: reduce)'])));

  it('scrolls by a drag and lets the click it ends in through to nothing', async () => {
    const list = await mount();
    const first = key(list, '定时');
    const rest = top(first);
    fireEvent.pointerDown(first, { button: 0, clientY: 300 });
    fireEvent.pointerMove(window, { clientY: 290 });
    fireEvent.pointerMove(window, { clientY: 240 });
    fireEvent.pointerUp(window, { clientY: 240 });
    expect(top(first)).toBeLessThan(rest);
    fireEvent.click(first);
    expect(window.location.hash).toBe('');
    fireEvent.click(first);
    expect(query().get('tab')).toBe('sched');
  });

  it('scrolls the keys under the window into view from 另有 N 项, a button', async () => {
    const list = await mount();
    const out = () => [...list.querySelectorAll<HTMLElement>('[data-stub="WatchKey"]')].filter((s) => s.hasAttribute('data-out')).map((s) => s.querySelector('button')!.getAttribute('aria-label'));
    const below = out();
    expect(below.length).toBeGreaterThan(0);
    const first = key(list, '定时');
    const rest = top(first);
    fireEvent.click(within(list).getByRole('button', { name: `另有 ${below.length} 项` }));
    expect(top(first)).toBeLessThan(rest);
    expect(out()).not.toContain(below[0]);
    expect(window.location.hash).toBe('');
  });

  it('shows no 待确认 dot from a cached read once AI 对话 is off', async () => {
    const client = createQueryClient();
    client.setQueryData(FACTS_KEY, await readMemory(Date.now()));
    expect(client.getQueryData<MemoryView>(FACTS_KEY)!.facts.some(isCandidate)).toBe(true);
    setPlugins({ 'plugins.light_ai': false });
    const list = await mount(client);
    expect(within(key(list, '档案')).queryByRole('img', { name: /条待处理$/ })).toBeNull();
  });
});

describe('home right list keys', () => {
  it('draws a page key locked at the list end while its plug-in is off, opening its switch', async () => {
    pluginsReset();
    setDevMode(false);
    const list = await mount();
    const all = within(list).getAllByRole('button').map((b) => b.getAttribute('aria-label'));
    for (const name of ['定时', '回顾', '当日动态', '时间']) {
      const b = key(list, name);
      expect(b.hasAttribute('disabled'), name).toBe(false);
      expect(b.hasAttribute('data-dormant'), name).toBe(true);
      expect(b.querySelector('[data-icon="lock"]'), name).toBeTruthy();
      expect(b.textContent, name).toContain(name);
      expect(all.indexOf(name), name).toBeGreaterThan(all.indexOf('隐私'));
    }
    for (const name of ['档案', '外观', '功能']) {
      expect(key(list, name).hasAttribute('data-dormant'), name).toBe(false);
      expect(key(list, name).querySelector('[data-icon="lock"]'), name).toBeNull();
    }
    fireEvent.click(key(list, '回顾'));
    expect(window.location.hash).toMatch(/^#\/features\?/);
    expect(query().get('item')).toBe('plugins.screen_awareness');
  });

  it('opens 动作生成 where ⌘K does, and while its plug-in is off draws it locked, opening its switch', async () => {
    let list = await mount();
    fireEvent.click(key(list, '动作生成'));
    expect(window.location.hash).toMatch(/^#\/character\?/);
    expect(query().get('pane')).toBe('motion');
    expect(query().get('view')).toBe('generate');
    cleanup();
    window.location.hash = '';
    setPlugins({ 'plugins.motion_generation': false });
    list = await mount();
    const b = key(list, '动作生成');
    expect(b.hasAttribute('data-dormant')).toBe(true);
    expect(b.querySelector('[data-icon="lock"]')).toBeTruthy();
    fireEvent.click(b);
    expect(window.location.hash).toMatch(/^#\/features\?/);
    expect(query().get('item')).toBe('plugins.motion_generation');
  });
});

describe('home page keys', () => {
  it('opens the tasks page, which says why it is off, from a locked 任务; another locked page key still opens its switch', async () => {
    setPlugins({ 'plugins.personal_agent': false, 'plugins.coding_sessions': false, 'plugins.daily_brief': false, 'plugins.light_ai': false, 'plugins.screen_awareness': false });
    await mount();
    const pages = screen.getByRole('group', { name: '主要页面' });
    const tasks = key(pages, '任务');
    expect(tasks.hasAttribute('data-dormant')).toBe(true);
    fireEvent.click(tasks);
    expect(window.location.hash).toMatch(/^#\/tasks\??$/);
    window.location.hash = '';
    fireEvent.click(key(pages, '记忆'));
    expect(window.location.hash).toMatch(/^#\/features\?/);
    expect(query().get('item')).toBe('plugins.light_ai');
  });
});
