import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdResponse, AgenticComplexBridge, DesktopCommand, DropItem, StackPayload } from '../../src/bridge/protocol';
import { setRunningPlugins } from '../../src/shell/plugins';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { dropChoices } from '../../src/surfaces/desktop/bubble/drop';
import { selectionSay } from '../../src/surfaces/desktop/cmd/input/selection';
import { stubMatchMedia } from './mediaStub';

// 拖给角色: what a drop on her offers on its card, per kind of drop and with the personal agent and web access on or off,
// and what each of its buttons sends.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
  setRunningPlugins({});
});

const SAMPLED = 1_800_000_000;
const file = (path: string): DropItem => ({ kind: 'file', path, name: path.split('/').at(-1)!, handle: `H:${path}` });
const REPORT = file('/Users/me/Documents/季度报告.pdf');
const FOLDER = file('/Users/me/Projects/工业区物流规划');
const LINK: DropItem = { kind: 'url', url: 'https://www.example-news.com/2026/12/07/technology/desktop-agents?utm_source=share' };
const TEXT: DropItem = { kind: 'text', text: '据点之间的物流线路在高峰时段会出现拥堵。' };

const scope = (files: number, roots: number, unsupported: string[] = []) => ({
  scope_id: 's1', files: Array.from({ length: files }, (_, i) => ({ path: `/f${i}` })), roots: Array.from({ length: roots }, (_, i) => ({ path: `/r${i}` })),
  unsupported: unsupported.map((path) => ({ path, reason: 'unsupported_type' })),
});

describe('dropChoices', () => {
  it('offers per kind of drop, after 问角色…: files and folders read or analyze, a link reads its page, text explains or translates', () => {
    expect(dropChoices([REPORT], scope(1, 0), true, true)).toEqual({ kind: 'files', acts: ['analyze', 'read'] });
    expect(dropChoices([REPORT, file('/a/b.md')], scope(2, 0), true, true)).toEqual({ kind: 'files', acts: ['analyze', 'read'] });
    expect(dropChoices([FOLDER], scope(0, 1), true, true)).toEqual({ kind: 'folder', acts: ['analyze', 'read'] });
    expect(dropChoices([LINK], null, true, true)).toEqual({ kind: 'link', acts: ['readPage'] });
    expect(dropChoices([TEXT], null, true, true)).toEqual({ kind: 'text', acts: ['translate', 'explain'] });
  });

  it('with the personal agent off every card offers only 问角色…', () => {
    expect(dropChoices([REPORT], null, false, true)).toEqual({ kind: 'files', acts: [] });
    expect(dropChoices([LINK], null, false, true)).toEqual({ kind: 'link', acts: [] });
    expect(dropChoices([TEXT], null, false, true)).toEqual({ kind: 'text', acts: ['translate', 'explain'] });
  });

  it('a mixed drop, files and folders together, several links or texts, or any file she cannot read has no card', () => {
    expect(dropChoices([REPORT, LINK], scope(1, 0), true, true)).toBeNull();
    expect(dropChoices([REPORT, FOLDER], scope(1, 1), true, true)).toBeNull();
    expect(dropChoices([LINK, { kind: 'url', url: 'https://b.example/' }], null, true, true)).toBeNull();
    expect(dropChoices([TEXT, TEXT], null, true, true)).toBeNull();
    expect(dropChoices([REPORT, file('/a/x.bin')], scope(1, 0, ['/a/x.bin']), true, true)).toBeNull();
    expect(dropChoices([file('/a/x.bin')], null, true, true)).toBeNull();
  });
});

/** BubbleRoot on the fake bridge; agentd answers `POST /agent/scopes` with `scoped` and `GET /character/runtime` with `web`. */
function mount({ agent = true, web = 'search', scoped = scope(1, 0) as unknown }: { agent?: boolean; web?: string; scoped?: unknown } = {}) {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  window.location.hash = '#/bubble';
  let cards: ((p: StackPayload) => void) | null = null;
  const commands = new Set<(c: DesktopCommand) => void>();
  vi.spyOn(bridge.stack, 'onCards').mockImplementation((cb) => {
    cards = cb;
    return () => {};
  });
  vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => {
    commands.add(cb);
    return () => commands.delete(cb);
  });
  const request = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path): Promise<AgentdResponse<unknown>> => {
    if (`${method} ${path}` === 'POST /agent/scopes') return { status: 201, body: scoped };
    if (`${method} ${path}` === 'GET /character/runtime') return { status: 200, body: { web_access: web, routes: { chat: { ready: true, error: null } } } };
    return { status: 404, body: null };
  });
  const say = vi.spyOn(bridge.desktop, 'say');
  const collapse = vi.spyOn(bridge.stack, 'collapse');
  const command = (c: DesktopCommand) => flush(async () => commands.forEach((cb) => cb(c)));
  const action = vi.spyOn(bridge.desktop, 'action').mockImplementation(async (name, arg) => {
    if (name !== 'quickInput') return;
    if (arg) await command({ kind: 'scope', ...(JSON.parse(arg) as { scopeId: string; files: number }) });
    await command({ kind: 'open', mode: 'input' });
  });
  render(<BubbleRoot />);
  setRunningPlugins(agent ? ['light_ai', 'personal_agent'] : ['light_ai']);
  const push = async (...drops: Array<{ id: string; at: number; items: DropItem[]; truncated?: boolean }>) => {
    await flush(async () => cards?.({ now: SAMPLED * 1000, cards: drops.map(({ id, at, items, truncated = false }) => ({ id, kind: 'notice', variant: 'drop', at, title: '拖给角色', truncated, items })), history: [] }));
    await flush(async () => {});
  };
  const drop = (...items: DropItem[]) => push({ id: 'drop-1', at: SAMPLED * 1000, items });
  return { bridge, request, say, collapse, action, drop, push };
}

const card = () => screen.getByRole('dialog', { name: '拖给角色' });
const buttons = () => within(card()).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent);
const press = (name: string) => flush(async () => fireEvent.click(within(card()).getByRole('button', { name })));

describe('the drop card', () => {
  it('shows on the decision paper at once, its choices waiting until agentd has scoped the drop', async () => {
    const b = mount();
    let answer: (r: AgentdResponse<unknown>) => void = () => {};
    const scoped = scope(1, 0);
    b.request.mockImplementation((method, path) => `${method} ${path}` === 'POST /agent/scopes'
      ? new Promise((resolve) => { answer = resolve; })
      : Promise.resolve({ status: 404, body: null }));
    await b.drop(REPORT);
    expect(card().querySelector('[data-stub="Paper"]')).not.toBeNull();
    within(card()).getByText('季度报告.pdf');
    expect(within(card()).getByRole('button', { name: '读取文件' }).getAttribute('aria-disabled')).toBe('true');
    await flush(async () => answer({ status: 201, body: scoped }));
    expect(within(card()).getByRole('button', { name: '读取文件' }).getAttribute('aria-disabled')).toBeNull();
  });

  it('a file shows its name and offers 问角色… 分析文件 读取文件, without opening 快速输入', async () => {
    const b = mount();
    await b.drop(REPORT);
    within(card()).getByText('季度报告.pdf');
    expect(within(card()).getByText('季度报告.pdf').closest('[title]')?.getAttribute('title')).toBe(REPORT.kind === 'file' ? REPORT.path : '');
    expect(buttons()).toEqual(['关闭', '问角色…', '分析文件', '读取文件']);
    expect(b.action).not.toHaveBeenCalled();
    expect(b.request).toHaveBeenCalledWith('POST', '/agent/scopes', { files: [{ handle: `H:${REPORT.kind === 'file' ? REPORT.path : ''}` }] });
  });

  it('读取文件 sends her a line to read it with its scope, and the card goes', async () => {
    const b = mount();
    await b.drop(REPORT);
    await press('读取文件');
    expect(b.say).toHaveBeenCalledWith({ text: '请读取我拖入的文件，概括主要内容', attachWindow: false, noMemory: false, scopeId: 's1' });
    expect(b.collapse).toHaveBeenCalledWith('drop-1');
    expect(screen.queryByRole('dialog', { name: '拖给角色' })).toBeNull();
  });

  it('分析文件 asks for a summary file handed over', async () => {
    const b = mount();
    await b.drop(REPORT);
    await press('分析文件');
    expect(b.say).toHaveBeenCalledWith({ text: '请分析我拖入的文件，并生成一份摘要文件', attachWindow: false, noMemory: false, scopeId: 's1' });
  });

  it('a folder offers 读取文件夹 and 分析文件夹 over the folder', async () => {
    const b = mount({ scoped: scope(0, 1) });
    await b.drop(FOLDER);
    within(card()).getByText('工业区物流规划');
    expect(buttons()).toEqual(['关闭', '问角色…', '分析文件夹', '读取文件夹']);
    await press('读取文件夹');
    expect(b.say).toHaveBeenCalledWith({ text: '请读取我拖入的文件夹，概括其中的内容', attachWindow: false, noMemory: false, scopeId: 's1' });
  });

  it('a link shows its host over its path, the whole address on hover, and 读取网页 sends it as the page she may read', async () => {
    const b = mount();
    await b.drop(LINK);
    within(card()).getByText('www.example-news.com');
    within(card()).getByText('/2026/12/07/technology/desktop-agents');
    expect(within(card()).getByText('www.example-news.com').closest('[title]')?.getAttribute('title')).toBe(LINK.kind === 'url' ? LINK.url : '');
    expect(buttons()).toEqual(['关闭', '问角色…', '读取网页']);
    await press('读取网页');
    const url = LINK.kind === 'url' ? LINK.url : '';
    expect(b.say).toHaveBeenCalledWith({ text: `请读取该网页并概括主要内容：${url}`, attachWindow: false, noMemory: false, readUrl: url });
  });

  it('with web access off a link offers only 问角色…', async () => {
    const b = mount({ web: 'off' });
    await b.drop(LINK);
    expect(buttons()).toEqual(['关闭', '问角色…']);
  });

  it('text explains or translates as the selection actions do', async () => {
    const b = mount();
    await b.drop(TEXT);
    expect(buttons()).toEqual(['关闭', '问角色…', '翻译', '解释']);
    await press('解释');
    expect(b.say).toHaveBeenCalledWith(selectionSay('explain', TEXT.kind === 'text' ? TEXT.text : ''));
  });

  it('text that 翻译 or 解释 would cut to /say\'s length says so, as does a text her side already clipped', async () => {
    const OVER = '附带内容超出长度限制，发送时将仅截取前段';
    const b = mount();
    await b.drop({ kind: 'text', text: '路'.repeat(2500) });
    within(card()).getByText(OVER);
    await b.push({ id: 'drop-2', at: SAMPLED * 1000, items: [TEXT], truncated: true });
    within(card()).getByText(OVER);
    await b.push({ id: 'drop-3', at: SAMPLED * 1000, items: [TEXT] });
    expect(within(card()).queryByText(OVER)).toBeNull();
  });

  it('with the personal agent off only 问角色… shows, and it opens 快速输入 with the dropped path and no scope', async () => {
    const b = mount({ agent: false });
    await b.drop(REPORT);
    expect(buttons()).toEqual(['关闭', '问角色…']);
    await press('问角色…');
    expect(b.request).not.toHaveBeenCalledWith('POST', '/agent/scopes', expect.anything());
    expect(b.action).toHaveBeenCalledWith('quickInput');
    screen.getByRole('dialog', { name: '快速输入' });
    expect(b.collapse).toHaveBeenCalledWith('drop-1');
  });

  it('问角色… opens 快速输入 with the drop’s scope', async () => {
    const b = mount();
    await b.drop(REPORT);
    await press('问角色…');
    expect(b.action).toHaveBeenCalledWith('quickInput', JSON.stringify({ scopeId: 's1', files: 1 }));
    within(screen.getByRole('dialog', { name: '快速输入' })).getByText('可读取 1 个文件');
  });

  it('✕ puts the card away without sending anything', async () => {
    const b = mount();
    await b.drop(REPORT);
    await press('关闭');
    expect(screen.queryByRole('dialog', { name: '拖给角色' })).toBeNull();
    expect(b.say).not.toHaveBeenCalled();
    expect(b.action).not.toHaveBeenCalled();
    expect(b.collapse).toHaveBeenCalledWith('drop-1');
  });

  it.each([
    ['with choices', scope(1, 0)],
    ['with none', scope(1, 0, [REPORT.kind === 'file' ? REPORT.path : ''])],
  ])('✕ while agentd still scopes the drop keeps it away once the scope comes back %s', async (_, scoped) => {
    const b = mount();
    let answer: (r: AgentdResponse<unknown>) => void = () => {};
    b.request.mockImplementation((method, path) => `${method} ${path}` === 'POST /agent/scopes'
      ? new Promise((resolve) => { answer = resolve; })
      : Promise.resolve({ status: 404, body: null }));
    await b.drop(REPORT);
    await press('关闭');
    expect(screen.queryByRole('dialog', { name: '拖给角色' })).toBeNull();
    await flush(async () => answer({ status: 201, body: scoped }));
    await flush(async () => {});
    expect(screen.queryByRole('dialog', { name: '拖给角色' })).toBeNull();
    expect(b.action).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: '快速输入' })).toBeNull();
  });

  it('a drop a newer one displaced is offered again once the newer one is put away', async () => {
    const b = mount();
    const older = { id: 'drop-a', at: SAMPLED * 1000, items: [REPORT] };
    const newer = { id: 'drop-b', at: SAMPLED * 1000 + 1000, items: [LINK] };
    await b.push(older);
    within(card()).getByText('季度报告.pdf');
    await b.push(older, newer);
    within(card()).getByText('www.example-news.com');
    await press('关闭');
    expect(b.collapse).toHaveBeenCalledWith('drop-b');
    await b.push(older, newer);
    expect(screen.queryByRole('dialog', { name: '拖给角色' })).toBeNull();
    await b.push(older);
    within(card()).getByText('季度报告.pdf');
    expect(b.collapse).not.toHaveBeenCalledWith('drop-a');
  });

  it('a send that did not go out keeps the card and says why', async () => {
    const b = mount();
    b.say.mockResolvedValue({ ok: false, reason: 'agentd' });
    await b.drop(REPORT);
    await press('读取文件');
    expect(within(card()).getByRole('alert').textContent).toBe('发送失败：后台服务未运行');
    expect(b.collapse).not.toHaveBeenCalled();
  });

  it('a mixed drop has no card and opens 快速输入 as before', async () => {
    const b = mount();
    await b.drop(REPORT, LINK);
    expect(screen.queryByRole('dialog', { name: '拖给角色' })).toBeNull();
    screen.getByRole('dialog', { name: '快速输入' });
  });
});
