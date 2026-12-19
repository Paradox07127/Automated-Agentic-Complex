// The help panel: 本页 / 手册 / 排障 switch; an entry renders its body with the saved key filled in, 带我去 jumps to its target,
// 重看本页导览 replays the page's tour; 排障 shows one fix card per error code, newest first.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ErrorRecordRow } from '../../src/bridge/logs';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { openHelp } from '../../src/features/help';
import { HelpPanel, recentErrors } from '../../src/features/help/HelpPanel';
import { manualEntry } from '../../src/features/help/manual';
import { REPLAY_GUIDE, START_GUIDE } from '../../src/guide/GuideLayer';
import { navRoute } from '../../src/shell/nav';

let bridge: ReturnType<typeof createFakeBridge>;

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.restoreAllMocks();
});

function show(page = 'chat') {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <HelpPanel page={page} />
    </QueryClientProvider>,
  );
  act(() => openHelp());
}

const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));

const row = (title: string) => {
  const id = [...document.querySelectorAll<HTMLElement>('[data-entry]')].find((r) => r.textContent?.includes(title));
  if (!id) throw new Error(`no row ${title}`);
  return id;
};

const E = (code: string, at: number): ErrorRecordRow => ({ source: 'agentd', at, component: 'agentd', code, message: `${code} message`, detail: null, turn_id: null, trace_id: null, req: null, count: 1 });

describe('HelpPanel', () => {
  it('opens on 本页 and switches between its three tabs', async () => {
    show();
    expect(screen.getByRole('dialog', { name: '帮助' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '本页' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('button', { name: /重看本页导览/ })).toBeTruthy();
    tab('手册');
    expect(screen.getByText('认识她')).toBeTruthy();
    expect(row('AI 对话')).toBeTruthy();
    tab('排障');
    expect(screen.getByText('最近的错误')).toBeTruthy();
    expect(row('模型连不上')).toBeTruthy();
    tab('本页');
    expect(screen.getByRole('button', { name: /重看本页导览/ })).toBeTruthy();
  });

  it('closes and replays the page tour from 重看本页导览', () => {
    const replay = vi.fn();
    window.addEventListener(REPLAY_GUIDE, replay);
    show();
    fireEvent.click(screen.getByRole('button', { name: /重看本页导览/ }));
    expect(replay).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    window.removeEventListener(REPLAY_GUIDE, replay);
  });

  it('lists the entries that land on the open page under 本页 and opens one in 手册', () => {
    show('character');
    fireEvent.click(row('导入角色包'));
    expect(screen.getByRole('tab', { name: '手册' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('heading', { name: '导入角色包' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /返回手册/ }));
    expect(screen.getByText('认识她')).toBeTruthy();
  });

  it('renders an entry with its saved key, its switch state and its related entries', async () => {
    vi.spyOn(bridge.settings, 'read').mockResolvedValue({ saved: { hk_ptt: '⌃⌥V' }, statuses: {} });
    show();
    tab('手册');
    fireEvent.click(row('语音：听她说、对她说'));
    expect(screen.getByRole('heading', { name: '语音：听她说、对她说' })).toBeTruthy();
    await waitFor(() => expect(document.querySelector('[data-entry-open="voice"]')?.textContent).toContain('按住 ⌃⌥V 说话'));
    expect(screen.getByText('已开启')).toBeTruthy();
    expect(document.querySelector('[data-entry-open="voice"] strong')?.textContent).toBe('做什么');
    fireEvent.click(screen.getByRole('button', { name: '她不说话或没声音' }));
    expect(screen.getByRole('heading', { name: '她不说话或没声音' })).toBeTruthy();
    expect(document.querySelectorAll('[data-entry-open="no-voice"] ol li')).toHaveLength(3);
    // troubleshooting.md is outside the manual: its link opens the public page in the browser.
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    fireEvent.click(screen.getByRole('button', { name: '排障 › 声音' }));
    expect(open).toHaveBeenCalledWith('https://github.com/Paradox07127/Automated-Agentic-Complex/blob/main/docs/troubleshooting.md#声音', '_blank');
  });

  it('closes and jumps to the entry’s target from 带我去', () => {
    show();
    tab('手册');
    fireEvent.click(row('AI 对话'));
    fireEvent.click(screen.getByRole('button', { name: /带我去/ }));
    expect(window.location.hash).toBe(`#${navRoute(manualEntry('ai-chat')!.target!)}`);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closes and starts the entry’s strong tour from 教我用; an entry without a tour has none', () => {
    const start = vi.fn();
    window.addEventListener(START_GUIDE, start);
    show();
    tab('手册');
    fireEvent.click(row('导入角色包'));
    fireEvent.click(screen.getByRole('button', { name: '教我用' }));
    expect(start).toHaveBeenCalledTimes(1);
    expect((start.mock.calls[0]![0] as CustomEvent).detail).toBe('teach-import');
    expect(screen.queryByRole('dialog')).toBeNull();
    window.removeEventListener(START_GUIDE, start);
    act(() => openHelp());
    tab('手册');
    fireEvent.click(row('她不说话或没声音'));
    expect(screen.queryByRole('button', { name: '教我用' })).toBeNull();
  });

  it('shows one fix card per error code under 排障, newest first', async () => {
    vi.spyOn(bridge.logs, 'errors').mockResolvedValue({ records: [E('auth_expired', 10), E('internal_error', 30), E('auth_expired', 20)] });
    show();
    tab('排障');
    await waitFor(() => expect(document.querySelectorAll('[data-stub="FixCard"]')).toHaveLength(2));
    expect([...document.querySelectorAll('[data-stub="FixCard"]')].map((c) => c.getAttribute('data-code'))).toEqual(['internal_error', 'auth_expired']);
    expect(screen.getByRole('button', { name: /打开内核设置/ })).toBeTruthy();
  });

  it('closes and jumps to a fix card’s nav target under 排障', async () => {
    vi.spyOn(bridge.logs, 'errors').mockResolvedValue({ records: [E('auth_expired', 10)] });
    show();
    tab('排障');
    fireEvent.click(await screen.findByRole('button', { name: /打开内核设置/ }));
    expect(window.location.hash).toBe(`#${navRoute({ page: 'settings', group: 'kernel', item: 'kcur' })}`);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says so under 排障 when there are no errors', async () => {
    vi.spyOn(bridge.logs, 'errors').mockResolvedValue({ records: [] });
    show();
    tab('排障');
    expect(await screen.findByText('近期无错误记录')).toBeTruthy();
  });

  it('closes and opens first-run setup from 重新运行首次设置 on every tab, with no confirm', async () => {
    const action = vi.spyOn(bridge.app, 'action').mockResolvedValue();
    show();
    for (const name of ['手册', '排障']) {
      tab(name);
      expect(screen.getByRole('button', { name: /重新运行首次设置/ })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole('button', { name: /重新运行首次设置/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(action).toHaveBeenCalledWith('open_onboarding'));
    expect(action).toHaveBeenCalledTimes(1);
  });
});

describe('recentErrors', () => {
  it('keeps the newest record of each code, at most five', () => {
    const rows = ['a', 'b', 'c', 'd', 'e', 'f', 'a'].map((c, i) => E(c, i));
    expect(recentErrors(rows).map((r) => `${r.code}${r.at}`)).toEqual(['a6', 'f5', 'e4', 'd3', 'c2']);
  });
});
