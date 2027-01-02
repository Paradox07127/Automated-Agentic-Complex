// The import window for the user's own model: consent, cancel, failure, the switch offered but not made, a rebuild, dropped files.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HeldFile, HeldModel, PackageCandidate } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { useConversion } from '../../src/features/character/conversion';
import { importReason } from '../../src/pages/character/importText';
import { motionDone } from '../../src/pages/character/labels';
import { usePackageImport, type ImportOptions } from '../../src/pages/character/PackageImport';
import { CharacterPage } from '../../src/pages/character/Page';
import { setNavRouter } from '../../src/shell/nav';
import { ToastHost } from '../../src/shell/toast';
import { pluginsReset } from './plugins';

const MODEL: HeldModel = {
  format: 'vrm1', members: ['box.vrm'], member: 'box.vrm',
  info: { name: '方块', author: '示例作者', version: null, comment: null, license: {}, mayChange: true, thumbnail: null },
  body: { bones: true, missing: [], expressions: 3, eyes: true, swings: false, physics: false, garments: true }, leftOut: [], missingTextures: [], bytes: 1024,
  bases: [{ id: 'si', name: '祀', usable: false, reason: 'outdated', lacks: [], voice: true, materials: true }, { id: 'cedar', name: '陈千语', usable: true, reason: null, lacks: [], voice: false, materials: false },
    { id: 'birch', name: '佩丽卡', usable: true, reason: null, lacks: [], voice: true, materials: true }], base: 'cedar',
};
const held = (more: Partial<HeldFile> = {}): HeldFile => ({ index: 0, file: 'box.vrm', kind: 'model', also: [], model: MODEL, error: null, ...more });

let bridge: ReturnType<typeof createFakeBridge>;
beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.restoreAllMocks();
});

function Harness({ toast, options, onChanged = () => {} }: { toast: () => void; options: ImportOptions; onChanged?: (ids: string[]) => void }) {
  const flow = usePackageImport(toast, onChanged, options);
  return (
    <>
      <button type="button" onClick={() => flow.start()}>开始</button>
      {flow.node}
    </>
  );
}

type Request = { step: string; task?: string; as?: string };
/** Opens the window on `file`, one or several; `start` answers what follows the first inspection. */
async function open(file: HeldFile | HeldFile[], start: (r: Request) => unknown = () => ({ ok: true, id: 'box', name: '方块', leftOut: [] }), packages: PackageCandidate[] = []) {
  const files = [file].flat();
  const calls = vi.spyOn(bridge.character, 'import').mockImplementation((async (r: Request) =>
    r.step === 'inspect' && r.task === undefined ? { ok: true, task: 't1', files, packages } : r.step === 'cancel' ? { ok: true } : start(r)) as never);
  const toast = vi.fn(), onSwitch = vi.fn(), onChanged = vi.fn();
  const draw = (current: ImportOptions['current']) => <Harness toast={toast} onChanged={onChanged} options={{ current, onSwitch }} />;
  const { rerender, unmount } = render(draw({ id: 'si', name: '祀' }));
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
  return { calls, toast, onSwitch, onChanged, unmount, become: (id: string) => rerender(draw({ id, name: id })) };
}
const key = (name: string) => within(screen.getByRole('dialog')).getByRole('button', { name });
const press = (el: HTMLElement) => act(async () => void fireEvent.click(el));

it('starts a model whose author forbids changes only after the user says they may use it, and switches only when asked', async () => {
  const { calls, onSwitch } = await open(held({ model: { ...MODEL, info: { ...MODEL.info, mayChange: false } } }));
  await press(key('导入'));
  expect(calls).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('switch', { name: '我有权使用这个模型' }));
  fireEvent.change(screen.getByRole('textbox', { name: '名字' }), { target: { value: ' 小方 ' } });
  await press(key('导入'));
  expect(calls).toHaveBeenLastCalledWith({ step: 'start', task: 't1', index: 0, as: 'model', name: '小方', base: 'cedar' });
  await screen.findByRole('dialog', { name: '「方块」已导入' });
  expect(onSwitch).not.toHaveBeenCalled();
  await press(key('换成这个角色'));
  expect(onSwitch).toHaveBeenCalledWith(expect.objectContaining({ id: 'box', name: '方块' }));
});

it('asks whether a model is a new character or a look, then whose; a new one starts with what is ticked of hers', async () => {
  const { calls, toast } = await open(held());
  const start = { step: 'start', task: 't1', index: 0, as: 'model', name: '方块' };
  const choose = async (field: string, name: string) => {
    await press(screen.getByRole('button', { name: field }));
    await press(screen.getByRole('option', { name }));
  };
  expect(screen.getByRole('switch', { name: '复制陈千语的语音' }).getAttribute('aria-disabled')).toBe('true');
  await press(screen.getByRole('switch', { name: '复制陈千语的设定' }));
  await choose('动作和光照取自', '佩丽卡');
  await press(screen.getByRole('switch', { name: '复制佩丽卡的语音' }));
  await press(key('导入'));
  expect(calls).toHaveBeenLastCalledWith({ ...start, base: 'birch', copy: ['persona', 'voice'] });
  await press(within(await screen.findByRole('dialog', { name: '「方块」已导入' })).getAllByRole('button', { name: '关闭' }).at(-1)!);
  await press(screen.getByRole('button', { name: '开始' }));
  await press(screen.getByRole('radio', { name: '外观' }));
  expect(screen.queryByRole('switch', { name: /^复制/ })).toBeNull();
  await choose('给谁穿', '佩丽卡');
  await press(key('导入'));
  expect(calls).toHaveBeenLastCalledWith({ ...start, base: 'birch', look: true });
  await waitFor(() => expect(toast).toHaveBeenCalledWith('「方块」已导入，换成佩丽卡后可以在「外观」里穿上'));
});

it('takes the clothes\' materials from her only when ticked, for a new character and a look, and only from one that has them', async () => {
  const { calls } = await open(held());
  const start = { step: 'start', task: 't1', index: 0, as: 'model', name: '方块' };
  const mine = (name: string) => screen.getByRole('switch', { name: `使用${name}的原版材质` });
  const choose = async (field: string, name: string) => {
    await press(screen.getByRole('button', { name: field }));
    await press(screen.getByRole('option', { name }));
  };
  expect(mine('陈千语').getAttribute('aria-disabled')).toBe('true');
  await choose('动作和光照取自', '佩丽卡');
  expect(mine('佩丽卡').getAttribute('aria-checked')).toBe('false');
  await press(mine('佩丽卡'));
  await press(screen.getByRole('radio', { name: '外观' }));
  expect(mine('佩丽卡').getAttribute('aria-checked')).toBe('true');
  await press(key('导入'));
  expect(calls).toHaveBeenLastCalledWith({ ...start, base: 'birch', look: true, materials: true });
});

it('starts a PMX that has physics of its own with them unless the user turns them off', async () => {
  const own = () => screen.getByRole('switch', { name: '使用模型自带的物理' });
  const { calls } = await open(held({ model: { ...MODEL, format: 'pmx', body: { ...MODEL.body, physics: true } } }));
  expect(own().getAttribute('aria-checked')).toBe('true');
  await press(own());
  await press(key('导入'));
  expect(calls).toHaveBeenLastCalledWith({ step: 'start', task: 't1', index: 0, as: 'model', name: '方块', base: 'cedar', physics: false });
});

it('makes clothes come off only when the user says so, and keeps what a character made before has', async () => {
  const start = { step: 'start', task: 't1', index: 0, as: 'model', name: '方块', base: 'cedar' };
  const own = () => screen.getByRole('switch', { name: '衣服可以拖下来' });
  const { calls } = await open(held());
  expect(own().getAttribute('aria-checked')).toBe('false');
  await press(own());
  await press(key('导入'));
  expect(calls).toHaveBeenLastCalledWith({ ...start, garments: true });
  cleanup();
  const again = await open(held({ model: { ...MODEL, garments: true } }));
  await press(own());
  await press(key('导入'));
  expect(again.calls).toHaveBeenLastCalledWith({ ...start, garments: false });
  cleanup();
  await open(held({ model: { ...MODEL, body: { ...MODEL.body, garments: false } } }));
  expect(own().getAttribute('aria-disabled')).toBe('true');
});

it('makes a character of her own of a model when no installed one can lend, and when the user takes the app\'s motions', async () => {
  const start = { step: 'start', task: 't1', index: 0, as: 'model', name: '方块' };
  const { calls } = await open(held({ model: { ...MODEL, bases: [], base: null } }));
  expect(screen.queryByRole('button', { name: '动作和光照取自' })).toBeNull();
  expect(screen.queryByRole('radio', { name: '外观' })).toBeNull();
  await press(key('导入'));
  expect(calls).toHaveBeenLastCalledWith({ ...start, base: '' });
  cleanup();
  const again = await open(held({ model: { ...MODEL, base: 'birch' } }));
  await press(screen.getByRole('switch', { name: '复制佩丽卡的设定' }));
  await press(screen.getByRole('button', { name: '动作和光照取自' }));
  await press(screen.getByRole('option', { name: '应用自带' }));
  expect(screen.queryByRole('switch', { name: /^复制/ })).toBeNull();
  await press(screen.getByRole('radio', { name: '外观' }));
  await press(screen.getByRole('radio', { name: '新角色' }));
  await press(screen.getByRole('button', { name: '动作和光照取自' }));
  await press(screen.getByRole('option', { name: '应用自带' }));
  await press(key('导入'));
  expect(again.calls).toHaveBeenLastCalledWith({ ...start, base: '' });
});

it('drops the choice of her materials with a change to one that has none', async () => {
  const { calls } = await open(held({ model: { ...MODEL, base: 'birch' } }));
  await press(screen.getByRole('switch', { name: '使用佩丽卡的原版材质' }));
  await press(screen.getByRole('button', { name: '动作和光照取自' }));
  await press(screen.getByRole('option', { name: '陈千语' }));
  await press(key('导入'));
  expect(calls).toHaveBeenLastCalledWith({ step: 'start', task: 't1', index: 0, as: 'model', name: '方块', base: 'cedar' });
});

it('puts a model dropped on 外观 on her at once; it can be made again and deleted there', async () => {
  show('/character?still=1&pane=look');
  const drop = await screen.findByRole('region', { name: '角色外观' });
  await act(async () => void fireEvent.drop(drop, { dataTransfer: { types: ['Files'], files: [new File(['x'], 'robe.pmx')] } }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByRole('radio', { name: '外观' }).getAttribute('aria-checked')).toBe('true');
  fireEvent.change(dialog.getByRole('textbox', { name: '名字' }), { target: { value: '袍子' } });
  await press(dialog.getByRole('button', { name: '导入' }));
  const worn = within(await screen.findByRole('region', { name: '当前穿着：袍子' }));
  await press(worn.getByRole('button', { name: '重做' }));
  expect(within(await screen.findByRole('dialog', { name: '重做「袍子」' })).queryByRole('radio')).toBeNull();
  await press(key('取消'));
  await press(worn.getByRole('button', { name: '删除' }));
  await press(within(await screen.findByRole('dialog', { name: '删除「袍子」' })).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(screen.queryByText('袍子')).toBeNull());
});

it('cancels a conversion by its task and says so', async () => {
  let end: (r: unknown) => void = () => {};
  const { calls, toast } = await open(held(), () => new Promise((r) => (end = r)));
  await press(key('导入'));
  await press(key('取消导入'));
  expect(calls).toHaveBeenLastCalledWith({ step: 'cancel', task: 't1' });
  await act(async () => end({ ok: false, reason: 'cancelled', detail: '' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(toast).toHaveBeenCalledWith('已取消导入');
});

it('comes back to the model with the reason when its conversion fails, so it can be tried again', async () => {
  await open(held(), () => ({ ok: false, reason: 'unsupported_texture', detail: 'face.dds' }));
  await press(key('导入'));
  expect(screen.getByRole('alert').textContent).toContain('face.dds');
  expect(key('导入')).toBeTruthy();
});

it.each([
  [{ code: 'duplicate_appearance', detail: 'Rain: Rain', as: 'outfit' as const }, /^该模组已导入/],
  [{ code: 'unsupported_mod', detail: 'Rain: unsupported_mod:eff_inside', as: 'outfit' as const }, /请直接选择它的 mod\.ini 所在的文件夹$/],
  [{ code: 'unsupported_model:timeout', detail: '300 s' }, /^处理时间过长，已停止/],
])('says the known cause of a failed import and what to do about it: %o', (failure, text) => {
  expect(importReason(failure)).toEqual({ text: expect.stringMatching(text) });
});

it('changes only the model whose file is picked, whatever else was set meanwhile, and stays usable when the source changed', async () => {
  const members = { ...MODEL, members: ['box.vrm', 'light.vrm', 'dark.vrm'] };
  const newer: PackageCandidate = { index: 1, file: 'x', id: 'cedar', name: '较新', incomingVersion: '2', installedVersion: '1', relation: 'newer', installedImports: { outfits: 0, motions: 0 }, outfitsLeft: [], ownModel: false };
  let read: (r: unknown) => void = () => {};
  await open(held({ model: members }), () => new Promise((r) => (read = r)), [newer]);
  const pick = async (name: string) => {
    await press(screen.getByRole('button', { name: '方块' }));
    await press(screen.getByRole('button', { name: '模型文件' }));
    await press(screen.getByRole('option', { name }));
    await press(key('返回列表'));
  };
  await pick('light.vrm');
  await press(screen.getByRole('switch', { name: '覆盖已安装版本：较新' }));
  await act(async () => read({ ok: true, task: 't1', files: [held({ model: { ...members, member: 'light.vrm', info: { ...MODEL.info, name: '方块', author: '另一位' } } })], packages: [newer] }));
  expect(screen.getByRole('switch', { name: '覆盖已安装版本：较新' }).getAttribute('aria-checked')).toBe('false');
  await press(screen.getByRole('button', { name: '方块' }));
  expect(screen.getByRole('dialog').textContent).toContain('另一位');
  await press(key('返回列表'));
  await pick('dark.vrm');
  await act(async () => read({ ok: true, task: 't1', files: [], packages: [newer] }));
  expect(screen.getByRole('alert').textContent).toContain('识别结果已失效');
  expect(key('导入 1 个').getAttribute('aria-disabled')).toBeNull();
});

it('imports an appearance for the character it was confirmed for, and does not dress the one who took her place', async () => {
  const wear = vi.spyOn(bridge.avatar, 'setAppearance');
  const roster = await bridge.character.list();
  const { calls, toast } = await open(held({ kind: 'outfit', file: 'Coat', model: null }), () => ({ ok: true, appearance: { id: 'mod_1', name: '雨衣' }, warnings: [] }));
  vi.spyOn(bridge.character, 'list').mockResolvedValue(roster.map((c) => ({ ...c, active: c.id === 'cedar' })));
  await press(key('导入'));
  expect(calls).toHaveBeenLastCalledWith({ step: 'start', task: 't1', index: 0, as: 'outfit', character: 'si' });
  await waitFor(() => expect(toast.mock.calls.map(([text]) => text)).toContain('已导入「雨衣」'));
  expect(toast).toHaveBeenCalledWith('切换外观未完成：当前角色已切换', { severity: 'warning' });
  expect(wear).not.toHaveBeenCalled();
});

it('lists the motions of a file with several, imports the ticked ones and says which did not come', async () => {
  const takes = ['Idle', 'Wave', 'Walk'].map((name, index) => ({ index, name, durationS: 2 }));
  const action = { id: 'glb_moves', title: 'moves · Idle', format: 'glb', warnings: [] };
  const { calls, toast } = await open(held({ kind: 'motion', file: 'moves.glb', model: null, takes }),
    () => ({ ok: true, actions: [action], failed: [{ title: 'moves · Walk', reason: 'too_long', detail: '' }] }));
  for (const name of ['Idle', 'Wave', 'Walk']) await press(screen.getByRole('checkbox', { name: new RegExp(name) }));
  expect(key('导入').getAttribute('aria-disabled')).toBe('true');
  for (const name of ['Walk', 'Idle']) await press(screen.getByRole('checkbox', { name: new RegExp(name) }));
  await press(key('导入'));
  expect(calls).toHaveBeenLastCalledWith({ step: 'start', task: 't1', index: 0, as: 'motion', character: 'si', music: false, takes: [2, 0] });
  await waitFor(() => expect(toast.mock.calls.map(([text]) => text).join()).toMatch(/成功 1、跳过 0、失败 1；moves · Walk：/));
});

it('shows the song that came with a motion, starts with it, without it once removed, and with another one chosen', async () => {
  const action = { id: 'glb_walk', title: '走路', format: 'glb', warnings: [] };
  const { calls } = await open(held({ file: 'walk.glb', also: ['motion', 'dance'], bgm: 'song.mp3' }), (r) => (r.step === 'music' ? { ok: true, bgm: 'other.wav' } : { ok: true, actions: [action], failed: [] }));
  const starts = async (music: boolean) => {
    await press(key('导入'));
    expect(calls).toHaveBeenLastCalledWith({ step: 'start', task: 't1', index: 0, as: 'motion', character: 'si', music });
  };
  expect(screen.getByRole('dialog').textContent).toContain('song.mp3');
  await starts(true);
  await press(screen.getByRole('button', { name: '开始' }));
  await press(key('移除'));
  expect(screen.getByRole('dialog').textContent).not.toContain('song.mp3');
  await press(key('选择音乐'));
  expect(calls).toHaveBeenLastCalledWith({ step: 'music', task: 't1', index: 0 });
  expect(screen.getByRole('dialog').textContent).toContain('other.wav');
  await press(key('移除'));
  await starts(false);
});

it('starts as a dance when a ZIP holds one and its model has no body, and as the character where it can be one', async () => {
  const stage = held({ file: 'stage.zip', also: ['dance'], error: { code: 'unsupported_model:missing_bone', detail: 'hips' } });
  const { calls, unmount } = await open(stage, () => ({ ok: true, drop: 'd1' }));
  await press(key('导入'));
  expect(calls).toHaveBeenLastCalledWith({ step: 'start', task: 't1', indices: [0], as: 'dance' });
  unmount();
  const { calls: hers } = await open(held({ file: 'girl.zip', also: ['dance'] }));
  await press(key('导入'));
  expect(hers).toHaveBeenLastCalledWith(expect.objectContaining({ step: 'start', as: 'model' }));
});

it('says in words what of a motion it left out', async () => {
  const action = { id: 'vrma_wave', title: '挥手', format: 'vrma', warnings: ['expressions_not_applied', 'translation_ignored'] };
  const { toast } = await open(held({ kind: 'motion', file: 'wave.vrma', model: null }), () => ({ ok: true, actions: [action], failed: [] }));
  await press(key('导入'));
  await waitFor(() => expect(toast).toHaveBeenCalledWith('已导入「挥手」（VRMA）。部分表情与角色的脸不对应，未应用；动作中骨骼的缩放或位移未应用'));
  action.warnings = [];
  expect(motionDone(action)).toBe('已导入「挥手」（VRMA）');
});

it('runs one import in the window: another page\'s waits, and does not take the running one\'s 取消导入', async () => {
  let end: (r: unknown) => void = () => {};
  const { calls, unmount } = await open(held(), () => new Promise((r) => (end = r)));
  await press(key('导入'));
  unmount();
  const toast = vi.fn();
  render(<Harness toast={toast} options={{}} />);
  const before = calls.mock.calls.length;
  await press(screen.getByRole('button', { name: '开始' }));
  expect(toast).toHaveBeenCalledWith('导入中', { severity: 'warning' });
  expect(calls.mock.calls.length).toBe(before);
  expect(useConversion.getState().task).toBe('t1');
  await act(async () => end({ ok: false, reason: 'cancelled', detail: '' }));
  expect(useConversion.getState().task).toBeNull();
});

function show(url: string, strict = false) {
  window.location.hash = `#${url}`;
  const router = createRouter({ routeTree: createRootRoute({ component: CharacterPage }), history: createMemoryHistory({ initialEntries: [url] }) });
  setNavRouter(router);
  const app = (
    <QueryClientProvider client={createQueryClient()}>
      <ToastHost />
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
  render(strict ? <StrictMode>{app}</StrictMode> : app);
}
async function page(url: string, strict = false) {
  show(url, strict);
  return screen.findByRole('button', { name: '全部角色' });
}

it('reads the files dropped on the page, and those dropped on her by their token', async () => {
  const calls = vi.spyOn(bridge.character, 'import');
  const all = await page('/character?still=1&import=tok', true);
  await waitFor(() => expect(calls).toHaveBeenCalledWith({ step: 'inspect', drop: 'tok' }, undefined));
  expect(calls).toHaveBeenCalledTimes(1);
  const file = new File(['x'], 'box.vrm');
  await act(async () => void fireEvent.drop(all, { dataTransfer: { types: ['Files'], files: [file] } }));
  expect(calls).toHaveBeenLastCalledWith({ step: 'inspect' }, [file]);
});

it('offers 重做 and no 导出 for a character of the user\'s own model, and keeps her name', async () => {
  window.location.hash = '#/character?still=1&own=1';
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  await press(await page('/character?still=1&own=1'));
  await press(within(screen.getByRole('dialog', { name: '全部角色' })).getByRole('button', { name: '管理' }));
  const pane = within(await screen.findByRole('region', { name: '角色管理' }));
  expect(pane.getByText('自己的模型')).toBeTruthy();
  expect(pane.queryByRole('button', { name: '导出 大肥鱼' })).toBeNull();
  await press(pane.getByRole('button', { name: '重做 大肥鱼' }));
  expect(within(await screen.findByRole('dialog', { name: '重做「大肥鱼」' })).queryByRole('textbox')).toBeNull();
});

it('rebuilds the models and outfit mods of the ticked characters in turn, goes on after one that fails and stops when cancelled', async () => {
  window.location.hash = '#/character?still=1&own=1';
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  await press(await page('/character?still=1&own=1'));
  await press(within(screen.getByRole('dialog', { name: '全部角色' })).getByRole('button', { name: '管理' }));
  const pane = within(await screen.findByRole('region', { name: '角色管理' }));
  const answers: unknown[] = [{ ok: false, reason: 'no_source', detail: 'imported_summer' }, { ok: true, id: 'imported_field', name: '野外装', leftOut: [] }, { ok: true, id: 'whale', name: '大肥鱼', leftOut: ['garments:x'] }];
  const calls = vi.spyOn(bridge.character, 'import').mockImplementation((async () => answers.shift() ?? { ok: false, reason: 'cancelled' }) as never);
  const again = async (...names: string[]) => {
    await press(pane.getByRole('button', { name: '多选' }));
    for (const name of names) await press(pane.getByRole('checkbox', { name }));
  };
  await again();
  expect(pane.getByRole('button', { name: '重做' }).getAttribute('aria-disabled')).toBe('true');
  for (const name of ['祀', '大肥鱼']) await press(pane.getByRole('checkbox', { name }));
  await press(pane.getByRole('button', { name: '重做 3 项' }));
  expect(calls.mock.calls.map(([r]) => [(r as { step: string }).step, (r as { character?: string }).character, (r as { appearance?: string }).appearance]))
    .toEqual(expect.arrayContaining([['rebuild', 'si', 'imported_summer'], ['rebuild', 'si', 'imported_field'], ['rebuild', 'whale', undefined]]));
  const said = await screen.findByText(/成功 2、跳过 0、失败 1/);
  expect(said.textContent).toContain('没有留下这套外观的原文件');
  expect(said.textContent).toContain('没有做出来');
  await again('祀', '大肥鱼');
  await press(pane.getByRole('button', { name: '重做 3 项' }));
  await screen.findByText(/成功 0、跳过 3、失败 0/);
  expect(calls).toHaveBeenCalledTimes(4);
});
