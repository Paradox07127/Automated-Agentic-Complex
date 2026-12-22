import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdResponse, AgenticComplexBridge, DesktopCommand, DropItem, StackPayload } from '../../src/bridge/protocol';
import { DEFAULT_PLUGINS, setRunningPlugins } from '../../src/shell/plugins';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { stubMatchMedia } from './mediaStub';

// 拖给角色: what a drop on her offers on its card, per kind of drop and with the personal agent and web access on or off,
// and what each of its buttons sends.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
  setRunningPlugins(DEFAULT_PLUGINS);
});

const SAMPLED = 1_800_000_000;
const file = (path: string): DropItem => ({ kind: 'file', path, name: path.split('/').at(-1)!, handle: `H:${path}` });
const REPORT = file('/Users/me/Documents/季度报告.pdf');
const LINK: DropItem = { kind: 'url', url: 'https://www.example-news.com/2026/12/07/technology/desktop-agents?utm_source=share' };
const TEXT: DropItem = { kind: 'text', text: '据点之间的物流线路在高峰时段会出现拥堵。' };

const scope = (files: number, roots: number, unsupported: string[] = []) => ({
  scope_id: 's1', files: Array.from({ length: files }, (_, i) => ({ path: `/f${i}` })), roots: Array.from({ length: roots }, (_, i) => ({ path: `/r${i}` })),
  unsupported: unsupported.map((path) => ({ path, reason: 'unsupported_type' })),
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

  it('读取文件 sends her a line to read it with its scope, and the card goes', async () => {
    const b = mount();
    await b.drop(REPORT);
    await press('读取文件');
    expect(b.say).toHaveBeenCalledWith({ text: '请读取我拖入的文件，概括主要内容', attachWindow: false, scopeId: 's1' });
    expect(b.collapse).toHaveBeenCalledWith('drop-1');
    expect(screen.queryByRole('dialog', { name: '拖给角色' })).toBeNull();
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
    expect(b.say).toHaveBeenCalledWith({ text: `请读取该网页并概括主要内容：${url}`, attachWindow: false, readUrl: url });
  });

  it('with web access off a link offers only 问角色…', async () => {
    const b = mount({ web: 'off' });
    await b.drop(LINK);
    expect(buttons()).toEqual(['关闭', '问角色…']);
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
    expect(b.request).not.toHaveBeenCalledWith('POST', '/agent/scopes', expect.anything(), undefined);
    expect(b.action).toHaveBeenCalledWith('quickInput');
    screen.getByRole('dialog', { name: '快速输入' });
    expect(b.collapse).toHaveBeenCalledWith('drop-1');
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

  it('a drop agentd could not scope keeps its card, says why, and ✕ puts it away', async () => {
    const b = mount();
    b.request.mockResolvedValue({ status: 503, body: null });
    await b.drop(REPORT);
    expect(within(card()).getByRole('alert').textContent).toMatch(/^无法打开快速输入：/);
    await press('关闭');
    expect(screen.queryByRole('dialog', { name: '拖给角色' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(b.collapse).toHaveBeenCalledWith('drop-1');
  });

  it('a send that did not go out keeps the card and says why', async () => {
    const b = mount();
    b.say.mockResolvedValue({ ok: false, reason: 'agentd' });
    await b.drop(REPORT);
    await press('读取文件');
    expect(within(card()).getByRole('alert').textContent).toBe('发送失败：后台服务未运行。请重启后台服务，再点一次');
    expect(b.collapse).not.toHaveBeenCalled();
  });
});
