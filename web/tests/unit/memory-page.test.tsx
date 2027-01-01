import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import type { StreamEvent } from '../../src/bridge/protocol';
import { followSettings } from '../../src/data/accessReset';
import i18n from '../../src/i18n';
import { createQueryClient } from '../../src/data/queryClient';
import { v31Id } from '../../src/mock/fixtures/ids';
import { MemoryPage } from '../../src/pages/memory/Page';
import { setDevMode } from '../../src/shell/devMode';
import { pluginKey } from '../../src/shell/plugins';
import { mountPage } from './mountPage';
import { pluginsOn, pluginsReset, setPlugins } from './plugins';

type Reply = { status: number; body: unknown; error?: { code: string } };
type Request = (method: string, path: string, body?: unknown) => Promise<Reply>;

let calls: Array<[string, string, unknown?]> = [];
let feeds: Array<(e: StreamEvent) => void> = [];
let reloads: Array<() => void> = [];
/** Answers a request in place of the mock agentd; undefined lets a read through and accepts a write. */
let answer: (method: string, path: string, body?: unknown) => Reply | Promise<Reply | undefined> | undefined;
let read: Request;

beforeEach(() => {
  pluginsOn();
  Element.prototype.scrollIntoView = vi.fn();
  const bridge = getBridge();
  read = bridge.agentd.request.bind(bridge.agentd) as Request;
  calls = [];
  feeds = [];
  reloads = [];
  answer = () => undefined;
  vi.spyOn(bridge.agentd, 'request').mockImplementation((async (method: string, path: string, body?: unknown) => {
    calls.push(body === undefined ? [method, path] : [method, path, body]);
    return (await answer(method, path, body)) ?? (method === 'GET' ? read(method, path) : { status: 200, body: { version: 2, facts_deleted: 2, ...(body as object) } });
  }) as typeof bridge.agentd.request);
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation((on, again) => {
    feeds.push(on);
    reloads.push(again);
    return () => {};
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  pluginsReset();
  localStorage.clear();
  window.location.hash = '';
});

function mount(query = '', view = 'about') {
  const at = `?still=1&view=${view}${query}`;
  window.location.hash = `#/memory${at}`;
  const client = createQueryClient();
  const { router } = mountPage(MemoryPage, `/${at}`, { client, toasts: true });
  return { router, client };
}

const writes = () => calls.filter(([m]) => m !== 'GET');
const detail = () => screen.findByRole('complementary', { name: '记忆详情' });
const editor = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: '编辑此条记忆' });
const type = (box: HTMLElement, value: string) => fireEvent.change(box, { target: { value } });
const factRow = (key: string) => document.querySelector<HTMLElement>(`[data-fact="${v31Id(key)}"] [role="button"]`)!;
async function openClear() {
  await waitFor(() => expect(document.querySelector('[data-fact]')).not.toBeNull());
  fireEvent.click(screen.getByRole('button', { name: /^管理/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /清空记忆/ }));
  return screen.findByRole('alertdialog');
}
/** Holds the next write of `method` until the returned function answers it. */
function hold(method: string) {
  let reply: ((r: Reply) => void) | undefined;
  answer = (m) => (m === method ? new Promise((r) => (reply = r)) : undefined);
  return async () => {
    await waitFor(() => expect(reply).toBeDefined());
    await act(async () => reply!({ status: 200, body: { version: 2 } }));
  };
}

it('a memory shows the words it was taken from, without the run of that chat', async () => {
  mount(`&sel=${v31Id('p1')}`);
  await waitFor(async () => expect((await detail()).textContent).toContain('先说结论，细节放后面'));
  expect(calls.filter(([, path]) => path.startsWith('/memory/runs/'))).toEqual([]);
});

it.each(['gap', 'reset'])('a %s of the feed reads each list again once', async (event) => {
  mount();
  await waitFor(() => expect(factRow('p1')).not.toBeNull());
  calls = [];
  // As the shell sends it: the event, then the reload.
  await act(async () => {
    feeds.forEach((on) => on({ event, id: '1', data: '{}' }));
    reloads.forEach((again) => again());
  });
  await waitFor(() => expect(calls.length).toBeGreaterThan(0));
  await act(async () => {});
  expect(calls.length).toBe(new Set(calls.map(([, path]) => path)).size);
});

describe('删除 and 清空', () => {
  it('Delete asks about the focused row, not the selected one; the delete names that one alone', async () => {
    mount(`&sel=${v31Id('p1')}`);
    await detail();
    factRow('a3').focus();
    fireEvent.keyDown(factRow('a3'), { key: 'Delete' });
    const ask = await screen.findByRole('alertdialog', { name: '删除该条记忆？' });
    expect(ask.textContent).toContain('在 demo-app 仓库开发角色应用');
    expect(writes()).toEqual([]);
    fireEvent.click(within(ask).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(writes()).toEqual([['DELETE', expect.stringMatching(new RegExp(`^/memory/facts/${v31Id('a3')}\\?expected_version=\\d+$`))]]));
  });

  it.each([
    [`&sel=${v31Id('p1')}`, '/memory?scope=facts'],
    ['&owner=si', '/memory?scope=character_facts&character=si'],
  ])('清空 at %s waits for the typed word and clears that scope only', async (query, path) => {
    mount(query);
    const ask = await openClear();
    const clear = within(ask).getByRole('button', { name: '清空' });
    fireEvent.click(clear);
    expect(writes()).toEqual([]);
    type(within(ask).getByRole('textbox', { name: '输入删除确认' }), '删除');
    fireEvent.click(clear);
    await waitFor(() => expect(writes()).toEqual([['DELETE', path]]));
  });

  it('an open 清空 closes when the address drops the character, so it cannot clear everyone', async () => {
    const { router } = mount('&owner=si');
    type(within(await openClear()).getByRole('textbox', { name: '输入删除确认' }), '删除');
    await act(async () => router.history.push('/?still=1&view=about'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(writes()).toEqual([]);
  });

  it('an open 新增 closes when the address drops the character, so her memory is not saved for everyone', async () => {
    const { router } = mount('&owner=si');
    fireEvent.click(await screen.findByRole('button', { name: /^新增/ }));
    type(within(await screen.findByRole('dialog', { name: '新增一条记忆' })).getByRole('textbox', { name: '内容' }), '只给她');
    await act(async () => router.history.push('/?still=1&view=about'));
    await waitFor(() => expect(factRow('p1')).not.toBeNull());
    expect(screen.queryByRole('dialog', { name: '新增一条记忆' })).toBeNull();
  });
});

describe('what is private', () => {
  it('自动记录 关 stops the recording', async () => {
    mount();
    const off = () => within(screen.getByRole('radiogroup', { name: '自动记录' })).getByRole('radio', { name: '关' });
    await waitFor(() => expect(factRow('p1')).not.toBeNull());
    fireEvent.click(off());
    fireEvent.click(off());
    await waitFor(() => expect(off().getAttribute('aria-checked')).toBe('true'));
    expect(writes()).toEqual([['PUT', '/memory/paused', { paused: true }]]);
  });

  it('自动记录 that could not be read shows neither 开 nor 关 and cannot be pressed', async () => {
    answer = (_m, path) => (path === '/memory' ? { status: 500, body: null, error: { code: 'internal' } } : undefined);
    mount();
    await screen.findByText(/^读取记忆失败：/);
    const options = within(screen.getByRole('radiogroup', { name: '自动记录' })).getAllByRole('radio');
    expect(options.map((o) => o.getAttribute('aria-checked'))).toEqual(['false', 'false']);
    options.forEach((o) => fireEvent.click(o));
    expect(writes()).toEqual([]);
  });

  it('不再提及 marks the memory open in the detail', async () => {
    const id = v31Id('g1');
    mount(`&sel=${id}`);
    fireEvent.click(within(await detail()).getByRole('button', { name: '更多' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '不再提及' }));
    await waitFor(() => expect(writes()).toEqual([['PUT', `/memory/facts/${id}/quiet`, { quiet: true }]]));
  });

  it.each(['a reset', 'an access change'])('回顾: %s takes the records off the page, and the one that was open does not open again', async (how) => {
    const item = (n: string) => ({ id: `obs-${n.repeat(32)}`, at: 1_797_746_400, origin: 'browser', metadata: { title: `记录${n}` }, excerpt: '' });
    let list: Promise<Reply> = Promise.resolve({ status: 200, body: { items: [item('a'), item('b')], next_cursor: null } });
    answer = (_m, path) =>
      path.startsWith('/observation/sources?') ? list : path.startsWith('/observation/sources/') ? { status: 200, body: { text: `原文${path[25]}`, next_offset: null } } : undefined;
    const changes: Array<(c: { ids: string[] }) => void> = [];
    vi.spyOn(getBridge().settings, 'onChange').mockImplementation((on) => (changes.push(on as (typeof changes)[number]), () => {}));
    const { client } = mount('&view=activity');
    followSettings(client, getBridge().settings.onChange);
    await act(async () => fireEvent.click(await screen.findByRole('tab', { name: /^回顾/ })));
    fireEvent.click(await screen.findByText('记录b'));
    await screen.findByText('原文b');
    const old = await list;
    let read!: (r: Reply) => void;
    list = new Promise((r) => (read = r));
    act(() => (how === 'a reset' ? feeds.forEach((on) => on({ event: 'reset', id: '1', data: '{}' })) : changes.forEach((on) => on({ ids: ['wintext'] }))));
    await waitFor(() => expect(screen.queryByText(/^(记录|原文)/)).toBeNull());
    await act(async () => read(old));
    await screen.findByText('原文a');
  });

  it('a character’s own memories are shown, exported and added under her name', async () => {
    const save = vi.spyOn(getBridge().files, 'saveAgentdExport').mockResolvedValue(true);
    mount('&owner=si');
    await waitFor(() => expect([...document.querySelectorAll('[data-fact]')].map((r) => r.getAttribute('data-fact')).sort()).toEqual([v31Id('o1'), v31Id('o2')]));
    fireEvent.click(screen.getByRole('button', { name: /^管理/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '导出 祀 的记忆' }));
    expect(save.mock.calls[0]![0].path).toBe('/memory/export?owner=character%3Asi');
    fireEvent.click(screen.getByRole('button', { name: /^新增/ }));
    const pop = await screen.findByRole('dialog', { name: '新增一条记忆' });
    type(within(pop).getByRole('textbox', { name: '内容' }), '只喝热水');
    fireEvent.click(within(pop).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(writes()).toEqual([['POST', '/memory/facts', { text: '只喝热水', kind: 'preference', owner: 'character:si' }]]));
  });

  it('新增 takes a name while none is kept, and no second one', async () => {
    const open = async () => {
      fireEvent.click(await screen.findByRole('button', { name: /^新增/ }));
      return within(await screen.findByRole('dialog', { name: '新增一条记忆' }));
    };
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /^全部/ }));
    expect((await open()).queryByText('称呼')).toBeNull();
    cleanup();
    answer = (_m, path) =>
      path === '/memory' ? read('GET', path).then((r) => ({ ...r, body: { ...(r.body as object), facts: (r.body as { facts: Array<{ kind: string }> }).facts.filter((f) => f.kind !== 'name') } })) : undefined;
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /^全部/ }));
    const pop = await open();
    expect(pop.queryByText('生日')).toBeNull();
    fireEvent.click(pop.getByText('称呼'));
    type(pop.getByPlaceholderText('小林'), '阿远');
    fireEvent.click(pop.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(writes()).toEqual([['POST', '/memory/facts', { text: '阿远', kind: 'name' }]]));
  });

  it('回顾: her guess of the activity and of the task and the context she keeps are put right without 开发者模式', async () => {
    setDevMode(false);
    answer = (_m, path) => (path.startsWith('/observation/sources?') ? { status: 200, body: { items: [], next_cursor: null } } : undefined);
    mount('', 'activity');
    fireEvent.click(await screen.findByRole('button', { name: '更正' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '参加会议' }));
    await waitFor(() => expect(writes()).toEqual([['PUT', '/context/activity', { activity: 'meeting', minutes: 60 }]]));
    fireEvent.click(await screen.findByRole('button', { name: '否认' }));
    await waitFor(() => expect(writes().at(-1)![1]).toMatch(/^\/task-understanding\/[^/]+\/reject$/));
    fireEvent.click(screen.getByRole('button', { name: '清除' }));
    await waitFor(() => expect(writes().slice(2).length).toBeGreaterThan(0));
    expect(writes().slice(2).every(([m, path]) => m === 'DELETE' && path.startsWith('/context/items/'))).toBe(true);
  });

  it('回顾: her guess is neither shown nor read while she is hidden, and read at once when she is back', async () => {
    const app = getBridge().app;
    const snap = await app.runtime();
    const listeners = new Set<(s: typeof snap) => void>();
    vi.spyOn(app, 'onRuntime').mockImplementation((f) => (listeners.add(f), f(snap), () => listeners.delete(f)));
    const reads = () => calls.filter(([, path]) => path === '/diag/state?block=context' || path.startsWith('/task-understanding')).length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    mount('', 'activity');
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    const shown = reads();
    expect(shown).toBeGreaterThan(2);
    expect(screen.queryByRole('button', { name: '否认' })).not.toBeNull();
    const hide = (hidden: boolean) => act(() => listeners.forEach((f) => f({ ...snap, visibility: { hidden } })));
    hide(true);
    expect(screen.queryAllByRole('button', { name: /^(更正|否认|清除)$/ })).toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(65_000));
    expect(reads()).toBe(shown);
    hide(false);
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(reads()).toBe(shown + 2);
  });

  it('?view=pipeline opens the first tab', async () => {
    mount('', 'pipeline');
    expect((await screen.findByRole('tab', { name: /^档案/ })).getAttribute('aria-selected')).toBe('true');
  });

  it('回顾: a source agentd no longer lets the page read takes its text off the screen', async () => {
    const id = `obs-${'b'.repeat(32)}`;
    let gone = false;
    answer = (_m, path) => {
      if (path.startsWith('/observation/sources?')) return { status: 200, body: { items: [{ id, at: 1_797_746_400, origin: 'browser', metadata: { title: '构建日志' }, excerpt: '' }], next_cursor: null } };
      if (path.startsWith(`/observation/sources/${id}`)) return { status: 200, body: gone ? { error: { code: 'source_unavailable' } } : { text: '旧的原文', next_offset: null } };
      return undefined;
    };
    const { client } = mount('&view=activity');
    await act(async () => fireEvent.click(await screen.findByRole('tab', { name: /^回顾/ })));
    await screen.findByText('旧的原文');
    gone = true;
    await act(() => client.invalidateQueries({ queryKey: ['memory', 'activity'] }));
    await screen.findByText('该来源已过期、已被排除或无读取权限');
    expect(screen.queryByText('旧的原文')).toBeNull();
  });

  it('回顾: turning off screen awareness hides cached records and stops reading them', async () => {
    const row = { id: 'tl-1797746400', at: 1_797_746_400, origin: 'timeline_summary', metadata: { app: '编辑器' }, excerpt: '' };
    answer = (_m, path) =>
      path.startsWith('/observation/sources?') ? { status: 200, body: { items: [row], next_cursor: null } }
        : path.includes(row.id) ? { status: 200, body: { text: '私有记录', next_offset: null } } : undefined;
    mount('', 'activity');
    await screen.findByText('私有记录');
    calls = [];
    act(() => setPlugins({ 'plugins.screen_awareness': false }));
    expect(calls.some(([, path]) => path.startsWith('/observation/sources'))).toBe(false);
    expect(document.body.textContent).not.toMatch(/私有记录|编辑器/);
    let finish!: (reply: Reply) => void;
    answer = (_m, path) => path.startsWith('/observation/sources?') ? new Promise<Reply>((resolve) => { finish = resolve; }) : undefined;
    act(() => pluginsOn());
    expect(document.body.textContent).not.toMatch(/私有记录|编辑器/);
    await act(async () => finish({ status: 200, body: { items: [], next_cursor: null } }));
    await screen.findByText('尚未整理出工作片段');
  });
});

describe('项目', () => {
  it('a project shows what each day got done, what is left and its sessions', async () => {
    mount();
    fireEvent.click(await screen.findByRole('tab', { name: /^项目/ }));
    await screen.findByText('验证断线恢复');
    const shown = within(screen.getByRole('complementary', { name: '项目详情' }));
    shown.getByText('断线重连已修好，重连检查通过');
    shown.getByText('验证主窗口展示');
  });

  it('a second link into the page searches for what it names', async () => {
    const { router } = mount('&q=重连', 'projects');
    const box = () => screen.findByRole<HTMLInputElement>('textbox', { name: /搜索/ });
    expect((await box()).value).toBe('重连');
    await act(async () => router.history.push('/?still=1&view=projects&q=窗口'));
    expect((await box()).value).toBe('窗口');
  });

  it('with none yet asks for no coding sessions, which only add to what the briefings tell', async () => {
    setPlugins({ 'plugins.light_ai': true, 'plugins.daily_brief': true, 'plugins.coding_sessions': false });
    answer = (_m, path) => (path === '/memory/projects' ? { status: 200, body: { projects: [] } } : undefined);
    mount('', 'projects');
    await screen.findByText('尚无项目记录');
    expect(screen.queryByRole('button', { name: '前往开启' })).toBeNull();
    expect(document.body.textContent).not.toContain('尚未开启');
  });
});

describe('the memory in the detail', () => {
  it('is one of the list: a search that leaves the selected one out shows another', async () => {
    mount(`&sel=${v31Id('p1')}`);
    await detail();
    type(screen.getByRole('textbox', { name: '搜索记忆' }), '不主动提醒');
    await waitFor(() => expect(factRow('p1')).toBeNull());
    expect((await detail()).textContent).not.toContain('先说结论，细节放后面');
    fireEvent.keyDown(document.body, { key: 'Delete' });
    expect((await screen.findByRole('alertdialog')).textContent).toContain('不主动提醒');
  });

  it('cannot be changed while agentd is gone', async () => {
    const { client } = mount(`&sel=${v31Id('p1')}`);
    await detail();
    answer = () => ({ status: 0, body: null, error: { code: 'offline' } });
    await act(() => client.invalidateQueries({ queryKey: ['memory', 'facts'] }));
    await waitFor(() => expect(screen.getByRole('button', { name: /^新增/ }).getAttribute('aria-disabled')).toBe('true'));
    fireEvent.click(within(await detail()).getByRole('button', { name: /^修改/ }));
    fireEvent.keyDown(factRow('p2'), { key: 'Enter' });
    expect(screen.queryByRole('textbox', { name: '编辑此条记忆' })).toBeNull();
    fireEvent.click(within(await detail()).getByRole('button', { name: '更多' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /^删除/ }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('asks for no episodes while 简报, which makes them, is off', async () => {
    setPlugins({ [pluginKey('light_ai')]: true });
    mount(`&sel=${v31Id('p3')}`);
    await detail();
    expect(calls.filter(([, path]) => path.startsWith('/episodes'))).toEqual([]);
    expect((await detail()).textContent).not.toContain(i18n.t('memory:source.loadFailed'));
  });
});

it('an avatar still being saved takes no other one from a picker closed and opened again', async () => {
  document.documentElement.setAttribute('data-kit', '');
  let saved!: () => void;
  const save = vi.spyOn(getBridge().settings, 'save').mockImplementation(() => new Promise((done) => (saved = () => done({ restart: 'none', values: {}, notApplied: [] }))));
  try {
    mount();
    const open = async () => {
      fireEvent.click(await screen.findByRole('button', { name: '更换头像' }));
      return within(await screen.findByRole('dialog', { name: '头像' }));
    };
    const first = await open();
    fireEvent.click(first.getByRole('button', { name: '头像 1' }));
    fireEvent.click(first.getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '头像' })).toBeNull());
    const second = () => within(screen.getByRole('dialog', { name: '头像' })).getByRole<HTMLButtonElement>('button', { name: '头像 2' });
    await open();
    fireEvent.click(second());
    await act(async () => {});
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => saved());
    await waitFor(() => expect(second().disabled).toBe(false));
  } finally {
    document.documentElement.removeAttribute('data-kit');
  }
});

describe('an edit is not lost', () => {
  it('the memory under 修改 stays when a newer one is recorded', async () => {
    const { client } = mount();
    fireEvent.click(within(await detail()).getByRole('button', { name: /^修改/ }));
    type(editor(), '草稿');
    answer = async (m, path) => {
      if (m !== 'GET' || path !== '/memory') return undefined;
      const r = await read(m, path);
      const body = r.body as { facts: Array<{ fact_id: string; kind: string; recorded_at: number }> };
      const first = document.querySelector('[data-fact]')!.getAttribute('data-fact');
      const kind = body.facts.find((f) => f.fact_id === first)!;
      return { ...r, body: { ...body, facts: [{ ...kind, fact_id: 'newer', recorded_at: kind.recorded_at + 60 }, ...body.facts] } };
    };
    await act(() => client.invalidateQueries({ queryKey: ['memory', 'facts'] }));
    await waitFor(() => expect(document.querySelector('[data-fact="newer"]')).not.toBeNull());
    expect(editor().value).toBe('草稿');
  });

  it('修改 does not write over a newer version, and keeps the draft', async () => {
    const id = v31Id('p2');
    const { client } = mount(`&sel=${id}`);
    fireEvent.click(within(await detail()).getByRole('button', { name: /^修改/ }));
    await read('PATCH', `/memory/facts/${id}`, { expected_version: 1, text: '晚上 11 点后不主动提醒' });
    await act(() => client.invalidateQueries({ queryKey: ['memory', 'facts'] }));
    await screen.findByText(/已在其他位置更新为「晚上 11 点后不主动提醒」/);
    answer = (m, path, body) => (m === 'PATCH' ? read(m, path, body) : undefined);
    type(editor(), '晚上 9 点后不主动提醒');
    fireEvent.keyDown(editor(), { key: 'Enter' });
    await screen.findByText('未能修改：已在其他位置更新，已重新读取');
    expect(writes()).toEqual([['PATCH', `/memory/facts/${id}`, { expected_version: 1, text: '晚上 9 点后不主动提醒' }]]);
    expect(editor().value).toBe('晚上 9 点后不主动提醒');
  });

  it('text typed while 修改 saves stays, in the same memory or in another opened meanwhile', async () => {
    mount(`&sel=${v31Id('p1')}`);
    fireEvent.click(within(await detail()).getByRole('button', { name: /^修改/ }));
    let answered = hold('PATCH');
    type(editor(), '回答先给结论');
    fireEvent.keyDown(editor(), { key: 'Enter' });
    type(editor(), '回答先给结论，再给理由');
    await answered();
    expect(editor().value).toBe('回答先给结论，再给理由');
    answered = hold('PATCH');
    fireEvent.keyDown(editor(), { key: 'Enter' });
    fireEvent.keyDown(factRow('p2'), { key: 'Enter' });
    type(editor(), '晚上 9 点后不主动提醒');
    await answered();
    expect(editor().value).toBe('晚上 9 点后不主动提醒');
  });

  it('text typed in another memory stays while 删除 of the one before is answered', async () => {
    mount(`&sel=${v31Id('p1')}`);
    await detail();
    const answered = hold('DELETE');
    fireEvent.keyDown(factRow('p1'), { key: 'Delete' });
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '删除' }));
    fireEvent.keyDown(factRow('p2'), { key: 'Enter' });
    type(editor(), '晚上 9 点后不主动提醒');
    await answered();
    expect(editor().value).toBe('晚上 9 点后不主动提醒');
  });
});

it('opens on the first tab that is on, and on 档案 for a memory asked for', async () => {
  setPlugins({ 'plugins.light_ai': false, 'plugins.daily_brief': false, 'plugins.screen_awareness': true });
  const open = async (query: string) => {
    mountPage(MemoryPage, `/?still=1${query}`, { client: createQueryClient(), toasts: true });
    const tab = (await screen.findAllByRole('tab', { selected: true }))[0]!.textContent;
    cleanup();
    return tab;
  };
  expect(await open('')).toContain('回顾');
  expect(await open(`&sel=${v31Id('p1')}`)).toContain('档案');
  setPlugins({ 'plugins.light_ai': true });
  expect(await open('')).toContain('档案');
});
