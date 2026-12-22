import { act as flush, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopCommand } from '../../src/bridge/protocol';
import i18n from '../../src/i18n';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { pluginsBody, STAGED_PLUGIN, USER_PLUGIN } from '../../src/mock/plugins';
import type { MockResponse, MockRoute } from '../../src/mock/types';
import type { UserPlugin } from '../../src/shell/pluginTable';
import { QuickInput } from '../../src/surfaces/desktop/cmd/input/QuickInput';

// 快速输入's 「/」: the actions of the user's plug-ins that are on, run through POST /plugins/<id>/actions/<action> with what
// the action reads; one that lacks its input says so and sends nothing.

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

/** 改写: one action on typed text and the selection. */
const BOTH: UserPlugin = {
  ...STAGED_PLUGIN, id: 'carol.rewrite', name: '改写', on: true, state: 'usable',
  actions: [{ id: 'redo', title: '改一下', inputs: ['typed', 'selection'] }],
};

const SELECTION: Extract<DesktopCommand, { kind: 'selection' }> = { kind: 'selection', text: '这个需求今天必须给我。', app: '备忘录', source: 'selection', truncated: false };

/** 翻译 and 翻译 全文: one action's name is the other's first word. */
const NESTED: UserPlugin = {
  ...STAGED_PLUGIN, id: 'dave.translate', name: '翻译', on: true, state: 'usable',
  actions: [{ id: 'short', title: '翻译', inputs: ['typed'] }, { id: 'full', title: '翻译 全文', inputs: ['typed'] }],
};

function mount(
  users: readonly UserPlugin[],
  attachment?: DesktopCommand,
  /** `failing`: how many GET /plugins answer 503 before the table comes. */
  over: { table?: MockRoute['handler']; action?: MockResponse; failing?: number } = {},
) {
  const posted: Array<{ path: string; body: unknown }> = [];
  let reads = 0;
  const routes: MockRoute[] = [
    { method: 'GET', path: '/plugins', handler: over.table ?? (() => (++reads <= (over.failing ?? 0) ? { status: 503, body: { detail: 'unavailable' } } : { status: 200, body: pluginsBody({ light_ai: true, screen_reading: true }, null, false, users) })) },
    { method: 'POST', path: '/plugins/:id/actions/:action', handler: ({ path, body }) => {
      posted.push({ path, body });
      return over.action ?? { status: 202, body: { line_id: 'l1', generation: 1, trace_id: 't1' } };
    } },
  ];
  window.agenticComplex = createFakeBridge({ surface: 'stack', still: true, routes });
  const sent = vi.fn();
  const say = vi.spyOn(window.agenticComplex.desktop, 'say');
  render(<QuickInput kind="capsule" role="她" autoFocus={false} look attachment={attachment as never} surface="quick_input" onClose={() => {}} onSent={sent} />);
  const box = screen.getByRole('textbox');
  const type = (text: string) => flush(async () => void fireEvent.change(box, { target: { value: text } }));
  const key = (k: string) => flush(async () => void fireEvent.keyDown(box, { key: k }));
  return { posted, sent, say, type, key, reads: () => reads };
}

const list = () => screen.findByRole('listbox', { name: '插件' });

describe('快速输入 with AI Chat off', () => {
  afterEach(() => setPlugins({}));

  it('drops the off notice and the failed send once AI Chat is turned on', async () => {
    let aiOn = false;
    const routes: MockRoute[] = [
      { method: 'GET', path: '/character/runtime', handler: () => (aiOn ? { status: 200, body: { routes: { chat: { ready: true, error: null } } } } : { status: 409, body: { error: 'plugin_off' } }) },
    ];
    setPlugins({ [pluginKey('light_ai')]: false });
    window.agenticComplex = createFakeBridge({ surface: 'stack', still: true, routes });
    vi.spyOn(window.agenticComplex.desktop, 'say').mockResolvedValue({ ok: false, reason: 'rejected', status: 409, code: 'plugin_off' });
    render(<QuickInput kind="capsule" role="她" autoFocus={false} look={false} surface="quick_input" onClose={() => {}} onSent={() => {}} />);
    await waitFor(() => expect(document.body.textContent).toContain(i18n.t('plugins:light_ai')));
    const box = screen.getByRole('textbox');
    await flush(async () => void fireEvent.change(box, { target: { value: '在吗' } }));
    await flush(async () => void fireEvent.keyDown(box, { key: 'Enter' }));
    const off = i18n.t('surfaces:quickInput.pluginOff');
    await waitFor(() => expect(document.body.textContent).toContain(i18n.t('surfaces:shared.sendFailed', { reason: off })));
    aiOn = true;
    await flush(async () => setPlugins({ [pluginKey('light_ai')]: true }));
    await waitFor(() => expect(document.body.textContent).not.toContain(off));
  });
});

describe('快速输入 「/」', () => {
  it('lists the actions of the plug-ins that are on, and none of one that is off', async () => {
    const q = mount([USER_PLUGIN, { ...STAGED_PLUGIN, on: false, state: 'off' }]);
    await q.type('/');
    const rows = within(await list()).getAllByRole('option').map((o) => o.textContent);
    expect(rows).toEqual([expect.stringContaining('翻译截图'), expect.stringContaining('日语翻译'), expect.stringContaining('翻一句话')]);
    expect(rows.join()).not.toContain('改得客气些');
  });

  it('sends nothing for an action that reads typed text while none follows it, and says what is missing', async () => {
    const q = mount([USER_PLUGIN]);
    await q.type('/翻一句话');
    await list();
    await q.key('Enter');
    expect(await screen.findByText('「翻一句话」要你在后面打一句话再发')).toBeTruthy();
    expect(q.posted).toEqual([]);
  });

  it('names the window an action that reads the screen looks at, and sends nothing when it may not be read', async () => {
    const q = mount([USER_PLUGIN]);
    const target = vi.spyOn(window.agenticComplex!.app, 'lookTarget').mockRejectedValueOnce({ code: 'blocked', detail: 'blacklisted' });
    await q.type('/翻译截图');
    await list();
    await q.key('Enter');
    expect(await screen.findByText(/前台窗口位于排除名单内/)).toBeTruthy();
    expect(q.posted).toEqual([]);
    await q.key('Enter');
    await waitFor(() => expect(q.posted).toEqual([
      { path: '/plugins/alice.screenshot-translate/actions/translate', body: { look_window: { window_id: 7, pid: 70, app: 'TextEdit', bundle_id: 'com.apple.TextEdit', title: 'notes.txt' } } },
    ]));
    expect(target).toHaveBeenCalledTimes(2);
  });

  it('names the attached window, not the one in front, for an action that reads the screen', async () => {
    const q = mount([USER_PLUGIN], { kind: 'window', windowId: 42, pid: 420, app: 'Preview', bundleId: 'com.apple.Preview', title: 'scan.pdf' });
    const front = vi.spyOn(window.agenticComplex!.app, 'lookTarget');
    await q.type('/翻译截图');
    await list();
    await q.key('Enter');
    await waitFor(() => expect(q.posted).toEqual([
      { path: '/plugins/alice.screenshot-translate/actions/translate', body: { look_window: { window_id: 42, pid: 420, app: 'Preview', bundle_id: 'com.apple.Preview', title: 'scan.pdf' } } },
    ]));
    expect(front).not.toHaveBeenCalled();
  });

  it('sends nothing for an action that reads the selection while none is attached', async () => {
    const q = mount([USER_PLUGIN]);
    await q.type('/日语');
    await list();
    await q.key('Enter');
    expect(await screen.findByText('「日语翻译」要先选中一段文字，再打开快速输入')).toBeTruthy();
    expect(q.posted).toEqual([]);
  });

  it('runs the picked action with the words after its name as typed and the attached selection as quote', async () => {
    const q = mount([USER_PLUGIN, BOTH], SELECTION);
    await q.type('/改一下 客气点');
    await list();
    await q.key('Enter');
    await waitFor(() => expect(q.posted).toHaveLength(1));
    expect(q.posted[0]).toEqual({ path: '/plugins/carol.rewrite/actions/redo', body: { typed: '客气点', quote: { text: SELECTION.text, app: '备忘录' } } });
    expect(q.sent).toHaveBeenCalledWith('/改一下 客气点', expect.any(Number));
  });

  it('runs the action with the longest name the line starts with', async () => {
    const q = mount([NESTED]);
    await q.type('/翻译 全文 你好');
    await list();
    await q.key('Enter');
    await waitFor(() => expect(q.posted).toEqual([{ path: '/plugins/dave.translate/actions/full', body: { typed: '你好' } }]));
  });

  it('sends nothing to her while the action list is still being read', async () => {
    const q = mount([USER_PLUGIN], undefined, { table: () => new Promise(() => {}) });
    await q.type('/翻一句话 hello');
    expect(await screen.findByText('正在读取插件动作…')).toBeTruthy();
    await q.key('Enter');
    expect(q.say).not.toHaveBeenCalled();
  });

  it('says the action list did not read, sends nothing to her, and ⏎ reads it again', async () => {
    let reads = 0;
    const q = mount([USER_PLUGIN], undefined, { table: () => (++reads === 1 ? { status: 500, body: { error: 'internal_error' } } : { status: 200, body: pluginsBody({ light_ai: true }, null, false, [USER_PLUGIN]) }) });
    await q.type('/翻一句话 hello');
    expect(await screen.findByText(/^没能读取插件动作：.*按 ⏎ 再试一次/)).toBeTruthy();
    await q.key('Enter');
    expect(q.say).not.toHaveBeenCalled();
    await waitFor(() => expect(reads).toBe(2));
    expect(within(await list()).getAllByRole('option').map((o) => o.textContent)).toEqual([expect.stringContaining('翻一句话')]);
  });

  it('says why agentd refused the action, with its own words for a plug-in turned off since', async () => {
    const q = mount([USER_PLUGIN], undefined, { action: { status: 409, body: { error: 'plugin_off' } } });
    await q.type('/翻一句话 hello');
    await list();
    await q.key('Enter');
    expect(await screen.findByText('发送失败：所需功能已关闭，请在「功能」开启后重试')).toBeTruthy();
  });

  it('runs the picked action from the send button too, and says nothing to her', async () => {
    const q = mount([USER_PLUGIN, BOTH], SELECTION);
    const say = vi.spyOn(window.agenticComplex!.desktop, 'say');
    await q.type('/改一下 客气点');
    await list();
    await flush(async () => void fireEvent.click(screen.getByRole('button', { name: '发送消息' })));
    await waitFor(() => expect(q.posted).toHaveLength(1));
    expect(q.posted[0]!.path).toBe('/plugins/carol.rewrite/actions/redo');
    expect(say).not.toHaveBeenCalled();
  });

  it('↓ picks the next action and esc folds the list without closing the box', async () => {
    const q = mount([USER_PLUGIN]);
    await q.type('/');
    const options = () => within(screen.getByRole('listbox', { name: '插件' })).getAllByRole('option');
    await list();
    expect(options()[0]!.getAttribute('aria-selected')).toBe('true');
    await q.key('ArrowDown');
    expect(options()[1]!.getAttribute('aria-selected')).toBe('true');
    await q.key('Escape');
    expect(screen.queryByRole('listbox', { name: '插件' })).toBeNull();
    expect(screen.getByRole('textbox')).toBeTruthy();
  });

  it('reads the plug-ins again at the next 「/」 after a read that failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const q = mount([USER_PLUGIN], undefined, { failing: 1 });
    await q.type('/');
    await waitFor(() => expect(q.reads()).toBe(1));
    expect(await screen.findByText(/^没能读取插件动作：/)).toBeTruthy();
    await q.type('');
    await q.type('/');
    expect(within(await list()).getAllByRole('option').length).toBeGreaterThan(0);
    expect(q.reads()).toBe(2);
  });
});
