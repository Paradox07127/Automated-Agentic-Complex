import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ErrorRecordRow } from '../../src/bridge/logs';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { openHelp } from '../../src/features/help';
import { HelpPanel } from '../../src/features/help/HelpPanel';
import { mergeCodex, searchCodex } from '../../src/features/codex/data';
import { GuideActions } from '../../src/features/message/GuideActions';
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

const tab = (name: RegExp) => fireEvent.click(screen.getByRole('tab', { name }));

const E = (code: string, at: number): ErrorRecordRow => ({
  source: 'agentd',
  at,
  component: 'agentd',
  code,
  message: `${code} message`,
  detail: null,
  turn_id: null,
  trace_id: null,
  req: null,
  count: 1,
});

describe('HelpPanel (Endfield Codex Modal)', () => {
  it('closes and jumps to a fix card’s nav target under 公告与排障', async () => {
    vi.spyOn(bridge.logs, 'errors').mockResolvedValue({ records: [E('auth_expired', 10)] });
    show();
    tab(/公告与排障/);
    fireEvent.click(await screen.findByRole('button', { name: /打开内核设置/ }));
    expect(window.location.hash).toBe(`#${navRoute({ page: 'settings', group: 'kernel', item: 'kcur' })}`);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('重新运行首次设置 closes the modal on its row in 设置 › 关于 and starts nothing itself', () => {
    const action = vi.spyOn(bridge.app, 'action').mockResolvedValue();
    show();
    fireEvent.click(screen.getByRole('button', { name: /重新运行首次设置/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.hash).toBe(`#${navRoute({ page: 'settings', group: 'about', item: 'onb' })}`);
    expect(action).not.toHaveBeenCalled();
  });

  it('opens directly to a requested manual entry via openHelp detail', () => {
    render(
      <QueryClientProvider client={createQueryClient()}>
        <HelpPanel page="home" />
      </QueryClientProvider>,
    );
    act(() => openHelp({ tab: 'manual', entryId: 'card-game' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(document.querySelector('[data-entry-open="card-game"]')).toBeTruthy();
  });

  it('merges online remote codex updates on top of offline built-in bundle', () => {
    const merged = mergeCodex({
      version: '20261221.abc123',
      notices: [
        {
          id: 'notice-remote-1',
          tag: 'RELEASE',
          date: '2026-12-21',
          title: '远程公告测试',
          summary: '测试联网同步',
          body: '正文内容',
        },
      ],
      entries: [{ id: 'ai-chat', title: 'AI 对话（远程更新）' }],
    });
    expect(merged.version).toBe('20261221.abc123');
    expect(merged.notices[0]?.id).toBe('notice-remote-1');
    expect(merged.entries.find((e) => e.id === 'ai-chat')?.title).toBe('AI 对话（远程更新）');
    expect(searchCodex('Ollama', merged).guides.some((g) => g.id === 'local-models')).toBe(true);
  });

  it('GuideActions navigates and opens embedded Codex cleanly', () => {
    const spy = vi.fn();
    window.addEventListener('agentic-complex:help-open', spy);
    render(
      <GuideActions
        actions={[
          { kind: 'open_page', label: '去开启屏幕识读', target: { page: 'features', item: 'plugins.screen_reading' } },
          { kind: 'open_codex', label: '看部署教程', tab: 'guides', guide_id: 'local-models' },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /去开启屏幕识读/ }));
    expect(window.location.hash).toBe(`#${navRoute({ page: 'features', item: 'plugins.screen_reading' })}`);
    fireEvent.click(screen.getByRole('button', { name: /看部署教程/ }));
    expect(spy).toHaveBeenCalledTimes(1);
    window.removeEventListener('agentic-complex:help-open', spy);
  });
});
