import { act as flush, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { pluginsBody, STAGED_PLUGIN, USER_PLUGIN } from '../../src/mock/plugins';
import type { MockResponse, MockRoute } from '../../src/mock/types';
import { localized, type UserPlugin } from '../../src/shell/pluginTable';
import { QuickInput } from '../../src/surfaces/desktop/cmd/input/QuickInput';
import type { Attachment } from '../../src/surfaces/desktop/cmd/input/selection';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

/** 改写: one action on typed text and the selection. */
const REWRITE: UserPlugin = {
  ...STAGED_PLUGIN, id: 'carol.rewrite', name: '改写', on: true, state: 'usable',
  actions: [{ id: 'redo', title: '改一下', inputs: ['typed', 'selection'] }],
};
const SELECTION: Attachment = { kind: 'selection', text: '这个需求今天必须给我。', app: '备忘录', source: 'selection', truncated: false };
const WINDOW: Attachment = { kind: 'window', windowId: 42, pid: 420, app: 'Preview', bundleId: 'com.apple.Preview', title: 'scan.pdf' };

/** The box with `text` typed; `reads` answers GET /plugins in turn, the last one for the rest. */
async function typed(text: string, attachment: Attachment | null = null, reads: Array<() => MockResponse | Promise<MockResponse>> = [], action: MockResponse = { status: 202, body: { line_id: 'l1' } }) {
  const onSent = vi.fn();
  const posted: Array<[string, unknown]> = [];
  const table = () => ({ status: 200, body: pluginsBody({ light_ai: true, screen_reading: true }, null, false, [USER_PLUGIN, REWRITE, { ...STAGED_PLUGIN, on: false, state: 'off' }]) });
  const routes: MockRoute[] = [
    { method: 'GET', path: '/plugins', handler: () => (reads.shift() ?? table)() },
    { method: 'POST', path: '/plugins/:id/actions/:action', handler: ({ path, body }) => (posted.push([path, body]), action) },
  ];
  window.agenticComplex = createFakeBridge({ surface: 'stack', still: true, routes });
  const say = vi.spyOn(window.agenticComplex.desktop, 'say');
  const front = vi.spyOn(window.agenticComplex.app, 'lookTarget');
  render(<QuickInput kind="capsule" role="她" autoFocus={false} look attachment={attachment} surface="quick_input" onClose={() => {}} onSent={onSent} />);
  await flush(async () => void fireEvent.change(screen.getByRole('textbox'), { target: { value: text } }));
  return { posted, onSent, say, front, enter: () => flush(async () => void fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })) };
}
const options = async () => within(await screen.findByRole('listbox', { name: '插件' })).getAllByRole('option').map((o) => o.textContent);

describe('快速输入 「/」', () => {
  it('lists the actions of the plug-ins that are on, and none of one that is off', async () => {
    await typed('/');
    expect(await options()).toEqual(['翻译截图', '日语翻译', '翻一句话', '改一下'].map((name) => expect.stringContaining(name)));
  });

  it.each([
    ['/翻一句话', '「翻一句话」要你在后面打一句话再发'],
    ['/日语', '先选中文字，再按「读取当前选中文本」的快捷键'],
  ])('sends nothing for %s without what it reads, and says what is missing', async (text, missing) => {
    const q = await typed(text);
    await options();
    await q.enter();
    expect(await screen.findByText(missing)).toBeTruthy();
    expect(q.posted).toEqual([]);
  });

  it('reads the attached window, else the one in front, and none that may not be read', async () => {
    const attached = await typed('/翻译截图', WINDOW);
    await options();
    await attached.enter();
    await waitFor(() => expect(attached.posted).toEqual([['/plugins/alice.screenshot-translate/actions/translate',
      { look_window: { window_id: 42, pid: 420, app: 'Preview', bundle_id: 'com.apple.Preview', title: 'scan.pdf' } }]]));
    expect(attached.front).not.toHaveBeenCalled();
    cleanup();
    const blocked = await typed('/翻译截图');
    blocked.front.mockRejectedValueOnce({ code: 'blocked', detail: 'blacklisted' });
    await options();
    await blocked.enter();
    expect(await screen.findByText(/前台窗口位于排除名单内/)).toBeTruthy();
    expect(blocked.posted).toEqual([]);
  });

  it('runs the picked action with the words after its name and the attached selection, says nothing to her, and names the line that answers it', async () => {
    const q = await typed('/改一下 客气点', SELECTION);
    await options();
    await flush(async () => void fireEvent.click(screen.getByRole('button', { name: '发送消息' })));
    await waitFor(() => expect(q.posted).toEqual([['/plugins/carol.rewrite/actions/redo', { typed: '客气点', quote: { text: SELECTION.text, app: '备忘录' } }]]));
    expect(q.say).not.toHaveBeenCalled();
    expect(q.onSent).toHaveBeenCalledExactlyOnceWith('/改一下 客气点', expect.any(Number), expect.objectContaining({ line: 'l1' }));
  });

  it('sends nothing to her while the action list is being read or did not read, and ⏎ reads it again', async () => {
    const reading = await typed('/翻一句话 hello', null, [() => new Promise(() => {})]);
    expect(await screen.findByText('正在读取插件动作…')).toBeTruthy();
    await reading.enter();
    expect(reading.say).not.toHaveBeenCalled();
    cleanup();
    const failed = await typed('/翻一句话 hello', null, [() => ({ status: 500, body: { error: 'internal_error' } })]);
    expect(await screen.findByText(/^未能读取插件动作：.*按 ⏎ 再试一次/)).toBeTruthy();
    await failed.enter();
    expect(await options()).toEqual([expect.stringContaining('翻一句话')]);
    expect(failed.say).not.toHaveBeenCalled();
  });

  it('sends nothing for the action of a plug-in that is off, says so, and as plain words only once Escape shut the list', async () => {
    const q = await typed(`/${localized(STAGED_PLUGIN.actions[0]!.title)} hello`, SELECTION);
    await screen.findByRole('listbox', { name: '插件' });
    await q.enter();
    expect(await screen.findByText(`「${localized(STAGED_PLUGIN.name)}」已关闭`)).toBeTruthy();
    expect([q.say.mock.calls, q.posted]).toEqual([[], []]);
    await flush(async () => void fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' }));
    await q.enter();
    expect(q.say).toHaveBeenCalledOnce();
  });

  it('says why agentd refused the action', async () => {
    const q = await typed('/翻一句话 hello', null, [], { status: 409, body: { error: 'plugin_off' } });
    await options();
    await q.enter();
    expect(await screen.findByText('发送失败：所需功能已关闭，请在「功能」开启后重试')).toBeTruthy();
  });
});
