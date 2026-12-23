import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { createQueryClient } from '../../src/data/queryClient';
import { MotionEditDialog } from '../../src/features/character/MotionEditDialog';
import type { MotionLibrary } from '../../src/features/character/useMotionLibrary';
import { MOTIONS } from '../../src/mock/character';
import { CharacterPage } from '../../src/pages/character/Page';
import { SwitchStatus } from '../../src/pages/character/NameBlock';
import { useSwitch } from '../../src/pages/character/useSwitch';
import { setNavRouter } from '../../src/shell/nav';
import { ToastHost } from '../../src/shell/toast';
import type { ImportState } from '../../../protocol/ui-bridge/motion.mts';
import { isDisabled } from './dom';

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
  const root = createRootRoute({ component: CharacterPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <ToastHost />
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(document.querySelector('[data-view="operator"] nav, [data-character-empty]')).not.toBeNull());
  return router;
}

const click = (el: Element) => act(async () => void fireEvent.click(el));
const rail = (name: string) => within(screen.getByRole('navigation', { name: '角色分区' })).getByRole('button', { name });
const head = async (name: string) => within(await screen.findByRole('group', { name: '角色头像' })).getByRole('button', { name });
const switchRow = (id: string) => document.querySelector<HTMLElement>(`[data-motion-switch="${id}"]`);
/** Turns 点头附和 off on 动作 › 开关 and leaves it unsaved. */
const turnNodOff = async () => {
  await waitFor(() => expect(document.querySelector('[data-motion="nod"]')).not.toBeNull());
  await click(screen.getByRole('tab', { name: /开关/ }));
  await click(within(switchRow('nod')!).getByRole('switch'));
  expect(within(switchRow('nod')!).queryByLabelText('未保存')).not.toBeNull();
};
/** Pushes the avatar process's state as the shell does. */
const avatarPushes = () => {
  let push: (s: RuntimeSnapshot) => void = () => {};
  vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => ((push = cb), () => {}));
  return async (avatar: Partial<RuntimeSnapshot['processes']['avatar']>) => {
    const s = await bridge.app.runtime();
    await act(async () => push({ ...s, processes: { ...s.processes, avatar: { ...s.processes.avatar, ...avatar } } }));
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
  await click(within(region).getByRole('button', { name: '导入…' }));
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

it('asks before 动作编排 drops unsaved motion switches', async () => {
  const router = await mount('&pane=motion');
  await turnNodOff();
  const pane = () => new URLSearchParams(router.state.location.searchStr).get('pane');
  await click(screen.getByRole('button', { name: '动作编排' }));
  const ask = await screen.findByRole('dialog', { name: '放弃未保存的动作开关？' });
  expect(pane()).toBe('motion');
  await click(within(ask).getByRole('button', { name: '放弃并前往' }));
  await waitFor(() => expect(pane()).toBe('chain'));
});

it('keeps a damaged package manageable without letting the user activate it', async () => {
  await mount('&pane=manage&pkg=damaged');
  await within(await screen.findByRole('region', { name: '角色管理' })).findByText('未命名角色包');
  cleanup();
  await mount('&pkg=damaged');
  await click(await screen.findByRole('button', { name: '全部角色' }));
  expect(isDisabled(await within(screen.getByRole('dialog', { name: '全部角色' })).findByRole('button', { name: '未命名角色包' }))).toBe(true);
});

it('asks before 卸载… in the ··· of 这个角色包', async () => {
  const removed = vi.spyOn(bridge.character, 'removePackage');
  await mount();
  await click(await screen.findByRole('button', { name: '角色包操作' }));
  await click(screen.getByRole('menuitem', { name: '卸载…' }));
  await click(within(await screen.findByRole('alertdialog', { name: '卸载 祀？' })).getByRole('button', { name: '取消' }));
  expect(removed).not.toHaveBeenCalledWith('si', expect.anything());
});

it('reads the roster again when an uninstall finds the catalog changed, and asks anew instead of removing', async () => {
  const remove = vi.spyOn(bridge.character, 'removePackage').mockImplementation(async (request) =>
    typeof request === 'string' ? { ok: false, reason: 'catalog_changed' } : { ok: true, cleanups: [] });
  const roster = await bridge.character.list();
  const list = vi.spyOn(bridge.character, 'list');
  await mount('&pane=manage');
  const manage = within(await screen.findByRole('region', { name: '角色管理' }));
  await act(async () => {});
  let settle!: (r: typeof roster) => void;
  list.mockImplementation(() => new Promise((ok) => (settle = ok)));
  await click(manage.getByRole('button', { name: '卸载 佩丽卡' }));
  await click(within(screen.getByRole('alertdialog', { name: '卸载 佩丽卡？' })).getByRole('button', { name: '卸载' }));
  await waitFor(() => expect(settle).toBeTypeOf('function'));
  expect(isDisabled(manage.getByRole('button', { name: '卸载 陈千语' }))).toBe(true);
  await act(async () => settle(roster.map((c) => (c.id === 'voice_a' ? { ...c, name: '示例丁' } : c))));
  expect(await screen.findByText('角色目录已更新并重新加载，请再次确认卸载操作。')).toBeTruthy();
  await click(manage.getByRole('button', { name: '卸载 示例丁' }));
  expect(screen.getByRole('alertdialog', { name: '卸载 示例丁？' })).toBeTruthy();
  expect(remove.mock.calls.filter(([request]) => typeof request === 'string')).toEqual([['voice_a', false]]);
});

it('says so when the uninstall cleanup check fails', async () => {
  vi.spyOn(bridge.character, 'removePackage').mockRejectedValue({ code: 'internal_error', detail: 'internal_error' });
  await mount();
  expect(await screen.findByText(/^未能读取卸载清理进度：/)).toBeTruthy();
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
  // A restart would fail again.
  await push({ state: 'failed', backoff: null, code: 'pack_clip_missing', detail: 'missing clips/idle.bin' });
  const row = (await screen.findByText('这个角色包载不进去')).closest('[role="alert"]') as HTMLElement;
  expect(within(row).getByRole('button', { name: '重新导入' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '重启角色画面' })).toBeNull();
  await push({ state: 'running', code: null, detail: null });
  await waitFor(() => expect(screen.queryByText('这个角色包载不进去')).toBeNull());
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

it('keeps unsaved motion switches when a roster reread fails, and says so', async () => {
  await mount('&demo=ok&pane=motion');
  await waitFor(() => expect(screen.getByText(/已修改/).textContent).toContain('2'));
  vi.spyOn(bridge.character, 'list').mockRejectedValue({ code: 'failed', detail: 'catalog' });
  try {
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
  } finally {
    focusManager.setFocused(undefined);
  }
  expect(await screen.findByText(/读取角色列表失败/)).toBeTruthy();
  expect(screen.getByText(/已修改/).textContent).toContain('2');
});

it('asks before 舞蹈 drops unsaved motion switches, and goes there once confirmed', async () => {
  const router = await mount('&pane=motion');
  await turnNodOff();
  await click(rail('舞蹈'));
  const ask = screen.getByRole('dialog', { name: '放弃未保存的动作开关？' });
  expect(router.state.location.search).toMatchObject({ pane: 'motion' });
  await click(within(ask).getByRole('button', { name: '放弃并前往' }));
  await waitFor(() => expect(router.state.location.search).toMatchObject({ pane: 'mmd' }));
});

it('drops the unsaved motion switches of the character before', async () => {
  let who = 'si';
  bridge.app.onRuntime((s) => void (who = s.character.current ?? who));
  const actions = bridge.avatar.actions.bind(bridge.avatar);
  // 佩丽卡 has nod too, and one action 祀 lacks.
  vi.spyOn(bridge.avatar, 'actions').mockImplementation(async () =>
    who === 'voice_a' ? [MOTIONS.find((a) => a.id === 'nod')!, { id: 'b_only', label: '只有佩丽卡', enabled: true, section: 'talk', durationS: 1, playable: true }] : actions());
  await mount('&pane=motion');
  await turnNodOff();
  await click(rail('总览'));
  await click(await head('佩丽卡'));
  await click(within(await screen.findByRole('dialog')).getByRole('button', { name: '切换' }));
  await waitFor(async () => expect((await head('佩丽卡')).getAttribute('aria-current')).toBe('true'));
  await click(rail('动作'));
  await waitFor(() => expect(switchRow('b_only')).not.toBeNull());
  expect(within(switchRow('nod')!).queryByLabelText('未保存')).toBeNull();
});

it('keeps a motion switch the host turned back on, and says why', async () => {
  const set = vi.spyOn(bridge.avatar, 'setActionSwitches').mockResolvedValue({ switches: { nod: true }, adjusted: [{ id: 'nod', reason: 'last_in_section' }] });
  await mount('&pane=motion');
  await turnNodOff();
  await click(screen.getByRole('button', { name: '保存' }));
  expect(set).toHaveBeenCalledWith('si', { nod: false });
  expect(await screen.findByText(/分区内至少保留一项/)).toBeTruthy();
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
