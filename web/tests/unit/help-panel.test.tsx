import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ids from '../../../protocol/ids.json' with { type: 'json' };
import type { ErrorRecordRow } from '../../src/bridge/logs';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { codexEntry } from '../../src/features/codex/data';
import { BUILTIN_NOTICES } from '../../src/features/codex/notices';
import { openHelp } from '../../src/features/help';
import { HelpPanel } from '../../src/features/help/HelpPanel';
import { HotkeyTables } from '../../src/features/help/tables';
import { recentErrors } from '../../src/features/help/TroubleTab';
import { GuideActions } from '../../src/features/message/GuideActions';
import i18n from '../../src/i18n';
import { navRoute, type NavTarget } from '../../src/shell/nav';
import { ToastHost } from '../../src/shell/toast';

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

function show(detail?: Parameters<typeof openHelp>[0], page = 'chat') {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <HelpPanel page={page} />
    </QueryClientProvider>,
  );
  act(() => openHelp(detail));
}

const dialog = () => screen.getByRole('dialog', { name: '公告' });
const tab = (name: RegExp) => screen.getByRole('tab', { name });
const button = (name: RegExp) => within(dialog()).getByRole('button', { name });
const at = (target: NavTarget) => `#${navRoute(target)}`;
const agentd = (path: string) => vi.mocked(bridge.agentd.request).mock.calls.filter((c) => c[1] === path);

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

describe('公告 window', () => {
  it('a recent error opens on its own paper; its fix button closes the window and goes to the row', async () => {
    vi.spyOn(bridge.logs, 'errors').mockResolvedValue({ records: [E('auth_expired', Date.now())] });
    show({ tab: 'trouble' });
    fireEvent.click(await screen.findByRole('button', { name: /打开 AI 引擎设置/ }));
    expect(window.location.hash).toBe(at({ page: 'settings', group: 'kernel', item: 'kcur' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('排障 without errors says so and opens on 常见问题', async () => {
    vi.spyOn(bridge.logs, 'errors').mockResolvedValue({ records: [] });
    show({ tab: 'trouble' });
    expect(await screen.findByText('最近没有报错')).toBeTruthy();
    expect(button(/常见问题/).getAttribute('aria-expanded')).toBe('true');
    expect(await screen.findByRole('heading', { level: 2, name: codexEntry('copy-diagnostics')!.title })).toBeTruthy();
  });

  it('重新运行首次设置 closes the window on its row in 设置 › 关于 and starts nothing itself', () => {
    const action = vi.spyOn(bridge.app, 'action').mockResolvedValue();
    show({ tab: 'manual' });
    fireEvent.click(button(/重新运行首次设置/));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.hash).toBe(at({ page: 'settings', group: 'about', item: 'onb' }));
    expect(action).not.toHaveBeenCalled();
  });

  it('an entry opens straight from openHelp, and an app: link in its text closes the window and goes there', () => {
    show({ entryId: 'voice' });
    expect(tab(/使用手册/).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(button(/^语音音量$/));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.hash).toBe(at({ page: 'features', item: 'voice_volume' }));
  });

  it('去设置 under AI 对话 goes to 设置 › AI 引擎, where the article connects a model', () => {
    show({ entryId: 'ai-chat' });
    fireEvent.click(button(/^去设置$/));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.hash).toBe(at({ page: 'settings', group: 'kernel' }));
  });

  it('a link to another article of the tab moves the focus to its row; a pick from the search leaves it in the field', () => {
    show({ entryId: 'first-steps' });
    const link = button(/^语音$/);
    link.focus();
    fireEvent.click(link);
    expect(document.activeElement?.getAttribute('aria-current')).toBe('true');
    expect(document.activeElement?.getAttribute('title')).toBe('语音');
    const search = within(dialog()).getByRole('textbox');
    search.focus();
    fireEvent.change(search, { target: { value: '快捷键' } });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(dialog().querySelector('[data-strip][aria-current]')?.getAttribute('title')).not.toBe('语音');
    expect(document.activeElement).toBe(search);
  });

  it('让她帮我配置 opens 对话 with one message that names the entry', async () => {
    vi.spyOn(bridge.agentd, 'request');
    show({ entryId: 'voice' });
    fireEvent.click(button(/帮我配置/));
    expect(window.location.hash).toBe(at({ page: 'chat' }));
    await waitFor(() => expect(agentd('/say')).toHaveLength(1));
    expect((agentd('/say')[0]![2] as { text: string }).text).toContain('「语音：听她说、对她说」');
  });

  it('a notice loses NEW once it was shown, and is saved as read', async () => {
    vi.spyOn(bridge.agentd, 'request');
    show();
    const strips = () => [...dialog().querySelectorAll('[data-g="cell"]')];
    const second = BUILTIN_NOTICES[1]!;
    await waitFor(() => expect(strips()[0]!.querySelector('[data-new]')).toBeNull());
    expect(strips()[1]!.querySelector('[data-new]')).not.toBeNull();
    fireEvent.click(within(strips()[1] as HTMLElement).getByRole('button'));
    await waitFor(() => expect(dialog().querySelector('[data-new]')).toBeNull());
    expect(agentd('/release-mail/read').map((c) => c[2])).toContainEqual({ ids: [`notice:${second.id}`] });
    expect(within(tab(/公告/)).queryByRole('img')).toBeNull();
  });

  it('公告 says when the notices could not be brought up to date, why, and when it tries again', async () => {
    const real = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path, body) =>
      path === '/codex/sync' ? Promise.resolve({ status: 200, body: { ok: false, offline: true, reason: 'URLError' } as never }) : real(method, path, body),
    );
    show();
    expect(await within(dialog()).findByText('没能更新公告：连不上文档网站。这里是上次保存的公告，联网后重新打开公告窗会再试')).toBeTruthy();
  });

  it('the permission table on Windows names no screen recording or accessibility, which the system there does not ask for', () => {
    window.agenticComplex = { ...window.agenticComplex!, platform: 'windows' };
    show({ entryId: 'permissions' });
    const table = within(dialog()).getByRole('table', { name: '系统权限' });
    expect(table.textContent).toContain('麦克风');
    expect(table.textContent).not.toContain('屏幕录制');
    expect(table.textContent).not.toContain('辅助功能');
  });

  it('the text after <!-- web --> is not in an entry, which says there is more', () => {
    const voice = codexEntry('voice')!;
    expect(voice.more).toBe(true);
    expect(voice.body).not.toContain('api_v2.py');
  });

  it('AI 对话 holds in the app the Ollama step its own text points to, in Chinese and English', () => {
    const chat = codexEntry('ai-chat')!;
    expect(chat.zh.body).toContain('OLLAMA_CONTEXT_LENGTH');
    expect(chat.en!.body).toContain('OLLAMA_CONTEXT_LENGTH');
  });

  it('a manual entry in Japanese says the manual is only in Chinese and English, and shows the English text', async () => {
    await act(() => i18n.changeLanguage('ja'));
    try {
      show({ entryId: 'voice' });
      const paper = within(screen.getByRole('dialog'));
      expect(paper.getByText('このマニュアルは今のところ中国語と英語だけです。ここでは英語版を表示しています')).toBeTruthy();
      expect(paper.getByRole('heading', { level: 2, name: codexEntry('voice')!.en!.title })).toBeTruthy();
    } finally {
      await act(() => i18n.changeLanguage('zh-Hans'));
    }
  });

  it('刚刚的报错 leaves out what is older than a day', () => {
    const at = Date.now();
    const row = (code: string, hours: number) => ({ code, at: at - hours * 3_600_000 }) as ErrorRecordRow;
    expect(recentErrors([row('old', 25), row('new', 23)]).map((r) => r.code)).toEqual(['new']);
  });

  it('a reply’s cards: a page, a guide on the website, and a tab the window no longer has', () => {
    const open = vi.spyOn(bridge.open, 'url').mockResolvedValue();
    show({ tab: 'manual' });
    render(
      <GuideActions
        actions={[
          { kind: 'open_page', label: '去开启屏幕识读', target: { page: 'features', item: 'plugins.screen_reading' } },
          { kind: 'open_codex', label: '看部署教程', tab: 'guides', guide_id: 'local-models' },
          { kind: 'open_codex', label: '看图鉴', tab: 'showcase' },
        ]}
      />,
    );
    fireEvent.click(within(dialog()).getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByRole('button', { name: /去开启屏幕识读/ }));
    expect(window.location.hash).toBe(at({ page: 'features', item: 'plugins.screen_reading' }));
    fireEvent.click(screen.getByRole('button', { name: /看部署教程/ }));
    expect(open).toHaveBeenCalledWith(`${ids.urls.docs_site}/guides/local-models/`);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /看图鉴/ }));
    expect(tab(/使用手册/).getAttribute('aria-selected')).toBe('true');
  });

  it('a follow-up card that is not sent says why in the window’s language', async () => {
    vi.spyOn(bridge.agentd, 'request').mockResolvedValue({ status: 503, body: null, error: { code: 'no_llm' } });
    await act(() => i18n.changeLanguage('en'));
    try {
      render(
        <>
          <GuideActions actions={[{ kind: 'ask_followup', label: 'Next step', prompt: 'What next?' }]} />
          <ToastHost />
        </>,
      );
      fireEvent.click(within(screen.getByRole('group', { name: 'Quick actions' })).getByRole('button', { name: /Next step/ }));
      expect(await screen.findByText("That wasn't sent: No model available yet. Please say it again on the Chat page")).toBeTruthy();
    } finally {
      await act(() => i18n.changeLanguage('zh-Hans'));
    }
  });
});

it('the manual’s hotkey tables show every key as a key cap', () => {
  render(<HotkeyTables keyLabel={(id) => `key ${id}`} />);
  const caps = screen.getAllByRole('img').map((e) => e.getAttribute('aria-label'));
  expect(caps).toEqual(expect.arrayContaining(['key hk_ptt', 'key hk_cmdk', 'Q', 'E', 'Esc']));
  expect(caps).toHaveLength(8 + 10 + 3);
});
