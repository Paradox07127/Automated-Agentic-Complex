import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { MotionEditDialog } from '../../src/features/character/MotionEditDialog';
import type { MotionLibrary } from '../../src/features/character/useMotionLibrary';
import { CharacterPage } from '../../src/pages/character/Page';
import { SwitchStatus } from '../../src/pages/character/NameBlock';
import { useSwitch } from '../../src/pages/character/useSwitch';
import { setNavRouter } from '../../src/shell/nav';
import type { ImportState } from '../../../protocol/ui-bridge/motion.mts';
import { isDisabled } from './dom';
import { mountPage } from './mountPage';

let bridge: AgenticComplexBridge;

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

async function mount(search = '') {
  window.location.hash = `#/character?still=1${search}`;
  const { router } = mountPage(CharacterPage, `/?still=1${search}`, { toasts: true });
  setNavRouter(router);
  await waitFor(() => expect(document.querySelector('[data-view="operator"] nav, [data-character-empty]')).not.toBeNull());
  return router;
}

const click = (el: Element) => act(async () => void fireEvent.click(el));
const head = async (name: string) => within(await screen.findByRole('group', { name: '角色头像' })).getByRole('button', { name });
const switchRow = (id: string) => document.querySelector<HTMLElement>(`[data-motion="${id}"]`);
/** Pushes the avatar process's state as the shell does. */
const avatarPushes = () => {
  const heard = new Set<(s: RuntimeSnapshot) => void>();
  vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => (heard.add(cb), () => heard.delete(cb)));
  return async (avatar: Partial<RuntimeSnapshot['processes']['avatar']>) => {
    const s = await bridge.app.runtime();
    await act(async () => heard.forEach((cb) => cb({ ...s, processes: { ...s.processes, avatar: { ...s.processes.avatar, ...avatar } } })));
  };
};

it('works without a character: one import key, and the roster read again after an import', async () => {
  const list = vi.spyOn(bridge.character, 'list').mockResolvedValue([]);
  const run = vi.spyOn(bridge.character, 'import').mockImplementation((async (request: { step: string }) =>
    request.step === 'inspect'
      ? { ok: true, task: 't', files: [], packages: [{ index: 0, source: '/p/a', file: 'a', id: 'a', name: '甲', incomingVersion: '1.0.0', installedVersion: null, relation: 'new', installedImports: { outfits: 0, motions: 0 }, outfitsLeft: [], ownModel: false }] }
      : { ok: true, results: [{ index: 0, source: '/p/a', name: '甲', id: 'a', outcome: 'installed' }] }) as never);
  await mount();
  const region = await screen.findByRole('region', { name: '当前无可用角色' });
  const reads = list.mock.calls.length;
  await click(within(region).getByRole('button', { name: '导入' }));
  const dialog = await screen.findByRole('dialog', { name: '导入「甲」' });
  expect(run).toHaveBeenCalledTimes(1);
  await click(within(dialog).getByRole('button', { name: '导入' }));
  expect(run).toHaveBeenLastCalledWith({ step: 'start', task: 't', items: [{ index: 0, replace: false }] });
  await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(reads));
});

it('a slow first read of her state does not undo a newer one: hidden stays hidden', async () => {
  const shown = await bridge.app.runtime();
  let late = () => {};
  vi.spyOn(bridge.app, 'runtime').mockReturnValue(new Promise((r) => { late = () => r(shown); }));
  let push: (s: RuntimeSnapshot) => void = () => {};
  vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => ((push = cb), () => {}));
  await mount('&pane=motion');
  await act(async () => push({ ...shown, visibility: { hidden: true } }));
  await screen.findByRole('button', { name: /显示角色并预览/ });
  await act(async () => late());
  expect(screen.queryByRole('button', { name: /显示角色并预览/ })).not.toBeNull();
});

it.each(['motion', 'chain'])('reads her motions on %s only while her renderer runs, and once it is back', async (pane) => {
  const push = avatarPushes();
  const actions = vi.spyOn(bridge.avatar, 'actions');
  window.location.hash = `#/character?still=1&pane=${pane}`;
  mountPage(CharacterPage, `/?still=1&pane=${pane}`);
  await waitFor(() => expect(document.querySelector(pane === 'chain' ? '[data-motion-graph]' : '[data-view="operator"] nav')).not.toBeNull());
  await push({ state: 'stopped' });
  expect(actions).not.toHaveBeenCalled();
  await push({ state: 'running' });
  await waitFor(() => expect(actions).toHaveBeenCalled());
});

it('keeps a damaged package manageable without letting the user activate it', async () => {
  await mount('&pane=manage&pkg=damaged');
  await within(await screen.findByRole('region', { name: '角色管理' })).findByText('未命名角色包');
  cleanup();
  await mount('&pkg=damaged');
  await click(await screen.findByRole('button', { name: '全部角色' }));
  expect(isDisabled(await within(screen.getByRole('dialog', { name: '全部角色' })).findByRole('button', { name: '未命名角色包' }))).toBe(true);
  // By keyboard: 全部角色, its cards, then 隐藏界面; a pick leaves the focus on 全部角色.
  const key = screen.getByRole('button', { name: '全部角色' }), cards = screen.getByRole('dialog', { name: '全部角色' });
  expect(cards.compareDocumentPosition(screen.getByRole('button', { name: '隐藏界面' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const card = cards.querySelector<HTMLElement>('[aria-current="true"]')!;
  card.focus();
  await click(card);
  expect([screen.queryByRole('dialog', { name: '全部角色' }), document.activeElement]).toEqual([null, key]);
});

it('asks before 卸载 and stops reading the removed operator’s profile', async () => {
  // Removing the last operator has no switch to another one before the roster is read.
  const last = (await bridge.character.list()).filter((c) => c.id === 'si');
  const removed = vi.spyOn(bridge.character, 'removePackage').mockResolvedValue({ ok: true });
  vi.spyOn(bridge.character, 'list').mockImplementation(async () => removed.mock.calls.length ? [] : last);
  const requests = vi.spyOn(bridge.agentd, 'request');
  const profiles = () => requests.mock.calls.filter(([, path]) => path === '/characters/si/profile').length;
  await mount();
  const answer = async (name: string) => {
    await click(await screen.findByRole('button', { name: '角色包操作' }));
    await click(screen.getByRole('menuitem', { name: '卸载' }));
    await click(within(await screen.findByRole('alertdialog', { name: '卸载 祀？' })).getByRole('button', { name }));
  };
  await answer('取消');
  expect(removed).not.toHaveBeenCalled();
  const before = profiles();
  expect(before).toBeGreaterThan(0);
  await answer('卸载');
  await screen.findByRole('region', { name: '当前无可用角色' });
  expect(profiles()).toBe(before);
});

it('offers in the ··· to take the last change back, with the disk space it takes, and does it at once', async () => {
  const change = vi.spyOn(bridge.character, 'lastChange').mockResolvedValue({ id: 'x', until: 1799200000, bytes: 327922008, characters: [{ id: 'voice_a', name: '佩丽卡', kind: 'updated', version: '1.0.2' }] });
  const undo = vi.spyOn(bridge.character, 'undo').mockImplementation(async () => (change.mockResolvedValue(null), { ok: true }));
  await mount();
  await click(await screen.findByRole('button', { name: '角色包操作' }));
  await click(await screen.findByRole('menuitem', { name: /^撤销更新：佩丽卡（占用 328 MB，保留到 / }));
  expect(await screen.findByText('已撤销上次改动')).toBeTruthy();
  expect(undo.mock.calls).toEqual([['x']]);
  await click(await screen.findByRole('button', { name: '角色包操作' }));
  await waitFor(() => expect(screen.queryByRole('menuitem', { name: /撤销/ })).toBeNull());
});

it('hides the page around her; the back key top left or Esc brings it back', async () => {
  await mount();
  const bare = () => document.querySelector('[data-view="operator"]')!.hasAttribute('data-bare');
  await click(await screen.findByRole('button', { name: '隐藏界面' }));
  expect(bare()).toBe(true);
  await click(screen.getByRole('button', { name: '显示界面' }));
  expect(bare()).toBe(false);
  await click(screen.getByRole('button', { name: '隐藏界面' }));
  await act(async () => void fireEvent.keyDown(document.body, { key: 'Escape' }));
  expect(bare()).toBe(false);
});

it('switches only after the confirm, and says where a refused switch stopped', async () => {
  const to = vi.spyOn(bridge.character, 'switchTo').mockResolvedValue({ ok: false, stage: 'avatar', reason: 'pack_clip_missing' });
  await mount();
  await click(await head('佩丽卡'));
  const ask = await screen.findByRole('dialog', { name: '切换至 佩丽卡？' });
  expect(to).not.toHaveBeenCalled();
  await click(within(ask).getByRole('button', { name: '切换' }));
  expect(to).toHaveBeenCalledWith('voice_a');
  expect((await screen.findByText(/^未能切换至 佩丽卡/)).closest('[role="alert"]')!.textContent).toContain('角色包缺少它要用的动作文件');
});

it('loads her from the click on her head, before the running tasks are read, and releases her when the switch is not confirmed', async () => {
  const prepare = vi.spyOn(bridge.character, 'prepare'), asked = () => prepare.mock.calls.map(([id]) => id);
  vi.spyOn(bridge.character, 'switchTo').mockResolvedValue({ ok: true });
  await mount();
  await click(await head('佩丽卡'));
  expect(asked()).toEqual(['voice_a']);
  await click(within(await screen.findByRole('dialog', { name: '切换至 佩丽卡？' })).getByRole('button', { name: '暂不切换' }));
  expect(asked()).toEqual(['voice_a', null]);
  await click(await head('佩丽卡'));
  await act(async () => void fireEvent.keyDown(await screen.findByRole('dialog', { name: '切换至 佩丽卡？' }), { key: 'Escape' }));
  expect(asked()).toEqual(['voice_a', null, 'voice_a', null]);
  await click(await head('佩丽卡'));
  await click(within(await screen.findByRole('dialog', { name: '切换至 佩丽卡？' })).getByRole('button', { name: '切换' }));
  expect(asked()).toEqual(['voice_a', null, 'voice_a', null, 'voice_a']);
  cleanup();
  expect(asked()).toHaveLength(5);
});

it('loads the head clicked last, and releases her when the page goes', async () => {
  const prepare = vi.spyOn(bridge.character, 'prepare');
  const { result, unmount } = renderHook(() => useSwitch({ runningTasks: () => new Promise(() => {}), ask: vi.fn(), onDone: () => {} }));
  act(() => result.current.request({ id: 'voice_a', name: '佩丽卡', en: '', active: false }, 'si', '祀'));
  act(() => result.current.request({ id: 'cedar', name: '陈千语', en: '', active: false }, 'si', '祀'));
  unmount();
  expect(prepare.mock.calls.map(([id]) => id)).toEqual(['voice_a', 'cedar', null]);
});

it('asks only about the head clicked last when an earlier task read answers later', async () => {
  const reads: Array<(t: Array<{ title: string }>) => void> = [];
  const ask = vi.fn();
  const { result } = renderHook(() => useSwitch({ runningTasks: () => new Promise((r) => reads.push(r)), ask, onDone: () => {} }));
  act(() => result.current.request({ id: 'voice_a', name: '佩丽卡', en: '', active: false }, 'si', '祀'));
  act(() => result.current.request({ id: 'cedar', name: '陈千语', en: '', active: false }, 'si', '祀'));
  await act(async () => reads[1]!([]));
  await act(async () => reads[0]!([]));
  expect(ask.mock.calls.map(([spec]) => spec.title)).toEqual(['切换至 陈千语？']);
});

it('follows the avatar process: stopped, a package it cannot load, running again', async () => {
  const push = avatarPushes();
  await mount();
  await screen.findByRole('button', { name: '全部角色' });
  expect(screen.queryByText('角色未运行')).toBeNull();
  await push({ state: 'backoff', backoff: 8 });
  expect((await screen.findByText('角色未运行')).closest('[role="status"]')?.textContent).toContain('将在 8 秒后重试');
  expect(screen.getByRole('button', { name: '重启角色画面' })).toBeTruthy();
  await push({ state: 'failed', backoff: null, code: 'gpu_unavailable', detail: 'vkCreateDevice -3' });
  expect(await screen.findByText(/这台电脑的显卡现在无法运行角色画面/)).toBeTruthy();
  expect(screen.getByRole('button', { name: '重启角色画面' })).toBeTruthy();
  // A restart would fail again.
  await push({ state: 'failed', backoff: null, code: 'pack_clip_missing', detail: 'missing clips/idle.bin' });
  const row = (await screen.findByText('无法载入这个角色包')).closest('[role="alert"]') as HTMLElement;
  expect(within(row).getByRole('button', { name: '重新导入' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '重启角色画面' })).toBeNull();
  await push({ state: 'running', code: null, detail: null });
  await waitFor(() => expect(screen.queryByText('无法载入这个角色包')).toBeNull());
});

it('keeps switching and persona available without a renderer and leaves the motion tools idle', async () => {
  const roster = await bridge.character.list();
  vi.spyOn(bridge.character, 'list').mockResolvedValue(roster.map((c) => ({ ...c, renderEnabled: !c.active })));
  const imported = vi.spyOn(bridge.character, 'listImportedMotions');
  const actions = vi.spyOn(bridge.avatar, 'actions');
  const push = avatarPushes();
  await mount('&pane=motion');
  await push({ state: 'stopped' });
  expect(isDisabled(await head('佩丽卡'))).toBe(false);
  expect(screen.getByRole('button', { name: '设定' })).toBeTruthy();
  for (const name of ['重启角色画面', '隐藏界面', '外观', '动作', '舞蹈']) expect(screen.queryByRole('button', { name })).toBeNull();
  expect(imported).not.toHaveBeenCalled();
  expect(actions).not.toHaveBeenCalled();
});

it('says she is hidden, not stopped, and 显示角色 shows her instead of restarting', async () => {
  await bridge.avatar.setVisible(false);
  const push = avatarPushes();
  const show = vi.spyOn(bridge.avatar, 'setVisible');
  const restart = vi.spyOn(bridge.supervisor, 'restart');
  await mount();
  await push({ state: 'stopped' });
  const row = (await screen.findByText('角色已隐藏')).closest('[role="status"]') as HTMLElement;
  await click(within(row).getByRole('button', { name: '显示角色' }));
  expect(show).toHaveBeenCalledWith(true);
  expect(restart).not.toHaveBeenCalled();
});

it('shows a character package import with its stage and percent, and holds the heads', async () => {
  const cbs = new Set<(s: ImportState) => void>();
  vi.spyOn(bridge.character, 'onImport').mockImplementation((cb) => (cbs.add(cb), () => cbs.delete(cb)));
  await mount();
  await screen.findByRole('button', { name: '全部角色' });
  const push = (s: ImportState) => act(async () => cbs.forEach((cb) => cb(s)));
  await push({ running: true, kind: 'package', title: 'jsspsi', stage: 'write', fraction: 0.35 });
  const run = screen.getByRole('status', { name: '导入进度' });
  for (const text of ['jsspsi', '导入角色 │ 写入角色包', '35%']) expect(run.textContent).toContain(text);
  expect(isDisabled(await head('佩丽卡'))).toBe(true);
  await push({ running: false, kind: null, title: null, stage: null, fraction: 0 });
  expect(screen.queryByRole('status', { name: '导入进度' })).toBeNull();
  expect(isDisabled(await head('佩丽卡'))).toBe(false);
});

it('keeps a motion switch the host turned back on, and says why', async () => {
  const set = vi.spyOn(bridge.avatar, 'setActionSwitches').mockResolvedValue({ switches: { nod: true }, adjusted: [{ id: 'nod', reason: 'required' }] });
  await mount('&pane=motion');
  await click(await screen.findByRole('switch', { name: '点头附和' }));
  expect(set).toHaveBeenCalledWith('si', { nod: false });
  expect(await screen.findByText(/核心必需动作/)).toBeTruthy();
  expect(within(switchRow('nod')!).getByRole('switch').getAttribute('aria-checked')).toBe('true');
});

it('does not rename a motion on the Enter that ends an IME composition', () => {
  const rename = vi.fn();
  const library = { rename, busy: false } as unknown as MotionLibrary;
  render(<MotionEditDialog edit={{ kind: 'rename', id: 'm', title: 'shi' }} removeNote="" onEdit={() => {}} library={library} />);
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', isComposing: true });
  expect(rename).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
  expect(rename).toHaveBeenCalledWith('m', 'shi');
});

it('reads the same over the stage as under the name block when a switch stopped, with both keys', () => {
  const sw = { phase: 'failed' as const, target: { id: 'voice_a', name: '佩丽卡', en: '', active: false }, stage: 1, reason: '', failure: { code: 'pack_clip_missing' }, component: 'renderer' as const };
  const retry = vi.fn();
  const dismiss = vi.fn();
  for (const onStage of [true, false]) {
    const { unmount } = render(<SwitchStatus sw={sw} currentName="祀" onStage={onStage} onRetry={retry} onDismiss={dismiss} />);
    const alert = screen.getByRole('alert');
    for (const words of ['未能切换至 佩丽卡', '当前仍为 祀', '角色包缺少它要用的动作文件', '中止于此步骤']) expect(alert.textContent).toContain(words);
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    fireEvent.click(within(alert).getByRole('button', { name: '关闭' }));
    unmount();
  }
  expect([retry.mock.calls.length, dismiss.mock.calls.length]).toEqual([2, 2]);
});
