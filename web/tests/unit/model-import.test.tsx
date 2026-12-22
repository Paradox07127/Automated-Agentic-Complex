// The import window for the user's own model: consent, cancel, failure, the switch offered but not made, a rebuild, dropped files.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HeldFile, HeldModel, PackageCandidate } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import i18n from '../../src/i18n';
import { useConversion } from '../../src/features/character/conversion';
import { usePackageImport, type ImportOptions } from '../../src/pages/character/PackageImport';
import { CharacterPage } from '../../src/pages/character/Page';
import { importReason } from '../../src/pages/character/importText';
import { setNavRouter } from '../../src/shell/nav';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { ToastHost } from '../../src/shell/toast';
import { pluginsReset } from './plugins';

const MODEL: HeldModel = {
  format: 'vrm1', members: ['box.vrm'], member: 'box.vrm',
  info: { name: '方块', author: '示例作者', version: null, comment: null, license: {}, mayChange: true, thumbnail: null },
  body: { bones: true, missing: [], expressions: 3, eyes: true, swings: false }, leftOut: [], missingTextures: [], triangles: 12, bytes: 1024,
  bases: [{ id: 'si', name: '祀', usable: false, reason: 'clip', lacks: [] }, { id: 'cedar', name: '陈千语', usable: true, reason: null, lacks: [] }], base: 'cedar',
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
const motion = (index = 0, file = 'wave.vrma') => held({ index, file, kind: 'motion', model: null });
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

it('titles the window with the name the character will get: the file\'s stem for a model without one, then what the user types', async () => {
  await open(held({ file: 'miku.pmx', model: { ...MODEL, format: 'pmx', members: ['miku.pmx'], member: 'miku.pmx', info: { ...MODEL.info, name: null } } }));
  expect(screen.getByRole('dialog', { name: '导入「miku」' })).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox', { name: '名字' }), { target: { value: '初音' } });
  expect(screen.getByRole('dialog', { name: '导入「初音」' })).toBeTruthy();
});

it('greys the characters that cannot lend their motions, with the reason', async () => {
  await open(held());
  fireEvent.click(screen.getByRole('button', { name: '动作和光照取自' }));
  const off = screen.getByRole('option', { name: '祀' });
  expect(off.getAttribute('aria-disabled')).toBe('true');
  expect(off.title).not.toBe('');
  fireEvent.click(off);
  expect(screen.getByRole('button', { name: '动作和光照取自' }).textContent).toContain('陈千语');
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

it('offers no import of a file it cannot use, only another one', async () => {
  await open(held({ error: { code: 'unsupported_model:no_skeleton', detail: '' } }));
  expect(screen.getByRole('alert').textContent).toContain('没有人形骨架');
  expect(within(screen.getByRole('dialog')).queryByRole('button', { name: '导入' })).toBeNull();
  expect(key('选别的文件…')).toBeTruthy();
});

it('stays on why a model cannot be read, with its other model files, until the user picks the motion in it', async () => {
  const file = held({ also: ['motion'], error: { code: 'unsupported_model:no_skeleton', detail: '' }, model: { ...MODEL, members: ['a/box.fbx', 'b/box.fbx', 'c.fbx'], member: 'a/box.fbx' } });
  await open(file, () => ({ ok: true, task: 't1', files: [file], packages: [] }));
  expect(screen.getByRole('alert').textContent).toContain('没有人形骨架');
  expect(within(screen.getByRole('dialog')).queryByRole('button', { name: '导入' })).toBeNull();
  // Two files of one name show their folders.
  await press(screen.getByRole('button', { name: '模型文件' }));
  expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['a/box.fbx', 'b/box.fbx', 'c.fbx']);
  await press(screen.getByRole('option', { name: 'c.fbx' }));
  await press(screen.getByRole('radio', { name: '动作' }));
  expect(key('导入')).toBeTruthy();
});

it('says that no installed character can lend its motions when none can', async () => {
  await open(held({ model: { ...MODEL, bases: MODEL.bases!.filter((b) => !b.usable), base: null } }));
  expect(screen.getByRole('dialog').textContent).toContain('没有一个已装角色能给这个模型提供动作');
});

it('changes only the model whose file is picked, whatever else was set meanwhile, and stays usable when the source changed', async () => {
  const members = { ...MODEL, members: ['box.vrm', 'light.vrm', 'dark.vrm'] };
  const newer: PackageCandidate = { index: 1, source: '/x', file: 'x', id: 'cedar', name: '较新', incomingVersion: '2', installedVersion: '1', relation: 'newer', installedImports: { outfits: 0, motions: 0 }, chainsLost: false, ownModel: false };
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
  await waitFor(() => expect(toast).toHaveBeenCalledWith('已导入「雨衣」'));
  expect(toast).toHaveBeenCalledWith('切换外观未完成：当前角色已切换', { severity: 'warning', persistent: true });
  expect(wear).not.toHaveBeenCalled();
});

it('sums up by the files chosen, though only one of them can be imported', async () => {
  const { calls, toast } = await open([motion(), held({ index: 1, kind: null, model: null, file: 'notes.txt', error: { code: 'unsupported_model:unknown_file', detail: 'notes.txt' } })],
    () => ({ ok: false, reason: 'no_animation', detail: '' }));
  await press(key('导入 1 个'));
  expect(calls).toHaveBeenLastCalledWith({ step: 'start', task: 't1', index: 0, as: 'motion', character: 'si' });
  // In the words of the motion import.
  await waitFor(() => expect(toast).toHaveBeenCalledWith('成功 0、跳过 1、失败 1；wave.vrma：文件中未包含有效动作数据', expect.anything()));
});

it('sums up what was not taken of each file, among several', async () => {
  const files = [motion(), held({ index: 1, kind: 'outfit', file: 'Coat', model: null }), held({ index: 2, file: 'box.vrm', model: { ...MODEL, leftOut: ['gaze'], missingTextures: ['a.png'] } })];
  const { toast } = await open(files, (r) => (r.as === 'motion' ? { ok: true, action: { id: 'm', title: 'wave', durationS: 1, hasBgm: false, format: 'vrma', warnings: ['a', 'b'] } }
    : r.as === 'outfit' ? { ok: true, appearance: { id: 'mod_1', name: '雨衣' }, warnings: ['geometry_not_applied'] } : { ok: true, id: 'box', name: '方块', leftOut: ['gaze', 'missing_texture:a.png'] }));
  await press(key('导入 3 个'));
  await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/成功 3.*wave.*有 2 条提示.*Coat.*「雨衣」，有 1 处提示.*方块.*没有用上的内容.*眼神.*缺少的贴图/), { severity: 'warning', persistent: true }));
});

it('hands all dances over at once, says so when that fails, and while 舞蹈 is off only where to turn it on', async () => {
  const dances = [held({ also: ['dance'] }), held({ index: 1, kind: 'dance', model: null, file: 'b.vmd' })];
  const { calls, toast } = await open(dances, () => Promise.reject({ code: 'gone' }));
  await press(screen.getByRole('button', { name: '方块' }));
  await press(screen.getByRole('radio', { name: '舞蹈' }));
  await press(key('返回列表'));
  await press(key('导入 2 个'));
  expect(calls).toHaveBeenLastCalledWith({ step: 'start', task: 't1', indices: [0, 1], as: 'dance' });
  await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining('导入未完成'), { severity: 'danger', persistent: true }));
  cleanup();
  const only = await open(dances.slice(1), () => Promise.reject({ code: 'gone' }));
  expect(only.calls).toHaveBeenLastCalledWith({ step: 'start', task: 't1', indices: [1], as: 'dance' });
  await waitFor(() => expect(only.toast).toHaveBeenCalledWith(expect.stringContaining('导入未完成'), { severity: 'danger', persistent: true }));
  cleanup();
  setPlugins({ [pluginKey('dance')]: false });
  const off = await open(dances.slice(1));
  expect(off.calls).toHaveBeenLastCalledWith({ step: 'inspect', folder: false }, undefined);
  expect(screen.getByRole('dialog').textContent).toContain('请在「功能」开启「舞蹈」');
});

it('tells what a conversion newly left out and could not carry over, also once its window is closed', async () => {
  const error = vi.spyOn(console, 'error');
  const model = { ...MODEL, leftOut: ['ik:左足'], missingTextures: ['a.png', 'a.png'] };
  const result = { ok: true, id: 'box', name: '方块', leftOut: ['ik:左足', 'missing_texture:a.png', 'gaze'], notCarriedOver: ['雨衣', '雨衣'] };
  await open(held({ model }), () => result);
  await press(key('导入'));
  const made = await screen.findByRole('dialog', { name: '「方块」已导入' });
  await press(within(made).getByRole('button', { name: /没有用上的内容/ }));
  expect(made.textContent).toContain('眼神');
  expect(made.textContent).not.toMatch(/左足|a\.png/);
  cleanup();
  let end: (r: unknown) => void = () => {};
  const { toast } = await open(held({ model }), () => new Promise((r) => (end = r)));
  await press(key('导入'));
  await press(within(screen.getByRole('dialog')).getAllByRole('button', { name: '关闭' })[0]!);
  await act(async () => end(result));
  await waitFor(() => expect(toast).toHaveBeenCalledWith('「方块」已导入；「雨衣」未能迁移至新版本；「雨衣」未能迁移至新版本', expect.objectContaining({ severity: 'warning' })));
  expect(error).not.toHaveBeenCalled();
});

it('reads who is there when the toast\'s 换成这个角色 is pressed', async () => {
  let end: (r: unknown) => void = () => {};
  const { toast, onSwitch, become } = await open(held(), () => new Promise((r) => (end = r)));
  await press(key('导入'));
  await press(within(screen.getByRole('dialog')).getAllByRole('button', { name: '关闭' })[0]!);
  await act(async () => end({ ok: true, id: 'box', name: '方块', leftOut: [] }));
  const { action } = toast.mock.calls.at(-1)![1] as { action: { onClick: () => void } };
  become('box');
  action.onClick();
  expect(onSwitch).not.toHaveBeenCalled();
  become('cedar');
  action.onClick();
  expect(onSwitch).toHaveBeenCalledTimes(1);
});

it('refreshes the roster and offers no second try when the installed model\'s sync is unconfirmed', async () => {
  const { toast, onChanged } = await open(held(), () => ({ ok: false, reason: 'catalog_sync_unconfirmed', detail: '' }));
  await press(key('导入'));
  await waitFor(() => expect(toast).toHaveBeenCalledWith('成功 0、跳过 0、失败 0、同步待确认 1；方块：角色库已更新，但没能确认写入磁盘。重启应用后若这次变更不见了，请再导入或删除一次', { severity: 'warning', persistent: true }));
  expect(onChanged).toHaveBeenCalledWith([]);
  expect(screen.queryByRole('dialog')).toBeNull();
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

it('names the cause it knows, and keeps the tool\'s words for one it does not', async () => {
  expect(importReason({ code: 'unsupported_model:missing_bone', detail: 'hips,head' }).text).not.toMatch(/hips|head/);
  expect(importReason({ code: 'unsupported_model:accessor', detail: 'bufferView 3' })).toEqual({ text: '这个文件读不了', raw: 'accessor: bufferView 3' });
  expect(importReason({ code: 'invalid_package', detail: 'bad-test.acchar: no end of central directory' })).toEqual({ text: '角色包内容损坏或格式不对，重新导入这个角色包' });
  expect(importReason({ code: 'unsupported_base:entry_name', detail: '/walk.keys' })).toEqual({ text: '这个角色包已损坏', raw: '/walk.keys' });
  expect(importReason({ code: 'unsupported_geometry', detail: 'Coat: unsupported_geometry:no_draw:Body', as: 'outfit' })).toEqual({ text: expect.stringContaining('Body') });
  await act(() => i18n.changeLanguage('en'));
  try {
    expect(importReason({ code: 'unsupported_model:no_skeleton' }).text).not.toMatch(/[一-鿿]/);
  } finally {
    await act(() => i18n.changeLanguage('zh-Hans'));
  }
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
const dropOnPage = (name: string) =>
  act(async () => void fireEvent.drop(document.querySelector('[data-page="character"]')!, { dataTransfer: { types: ['Files'], files: [new File(['x'], name)] } }));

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

it.each([
  ['&demo=ok&pane=motion', '放弃未保存的动作开关？'],
  ['&pane=chain', '放弃未保存的改动？'],
])('asks before a dropped dance leaves unsaved edits (%s)', async (at, title) => {
  Element.prototype.setPointerCapture = () => undefined;
  Element.prototype.releasePointerCapture = () => undefined;
  const calls = vi.spyOn(bridge.character, 'import').mockImplementation((async (r: Request) =>
    r.step === 'inspect' ? { ok: true, task: 't1', files: [held({ kind: 'dance', model: null, file: 'b.vmd' })], packages: [] } : { ok: true, drop: 'd1' }) as never);
  show(`/character?still=1${at}`);
  if (at.includes('chain')) {
    const canvas = await screen.findByRole('group', { name: '动作图' });
    await press(canvas.querySelector<HTMLElement>('[data-shape="trigger"]')!);
    await press(within(screen.getByRole('complementary', { name: '检视' })).getAllByRole('button', { name: /的权重：增加$/ })[0]!);
  } else await waitFor(() => expect(screen.getByText(/已修改/).textContent).toContain('2'));
  await dropOnPage('b.vmd');
  const ask = await screen.findByRole('dialog', { name: title });
  expect(calls).toHaveBeenCalledTimes(1);
  await press(within(ask).getByRole('button', { name: '放弃并前往' }));
  expect(calls).toHaveBeenLastCalledWith({ step: 'start', task: 't1', indices: [0], as: 'dance' });
  await waitFor(() => expect(window.location.hash).toContain('drop=d1'));
});

it('reads her mod switches again after an appearance is imported from the page', async () => {
  vi.spyOn(bridge.character, 'import').mockImplementation((async (r: Request) =>
    r.step === 'inspect' ? { ok: true, task: 't1', files: [held({ kind: 'outfit', model: null, file: 'Coat' })], packages: [] } : bridge.character.importOutfit()) as never);
  const read = vi.spyOn(bridge.agentd, 'request');
  const tables = () => read.mock.calls.filter(([, path]) => path.endsWith('/mod-settings')).length;
  show('/character?still=1&pane=look');
  await waitFor(() => expect(tables()).toBe(1));
  await dropOnPage('Coat');
  await press(key('导入'));
  await waitFor(() => expect(tables()).toBe(2));
});

it('the demo bridge: a cancelled conversion adds no character; an imported one has a card to edit', async () => {
  vi.restoreAllMocks();
  const start = async (cancel: boolean) => {
    const r = await bridge.character.import({ step: 'inspect', folder: false });
    if (!r.ok) throw new Error(r.reason);
    const made = bridge.character.import({ step: 'start', task: r.task, index: 0, as: 'model', name: '小方', base: 'cedar' });
    if (cancel) {
      expect(await bridge.character.import({ step: 'cancel', task: 'other' })).toEqual({ ok: false });
      expect(await bridge.character.import({ step: 'cancel', task: r.task })).toEqual({ ok: true });
    }
    return made;
  };
  window.location.hash = '#/character?still=1&imp=vrm';
  const before = (await bridge.character.list()).length;
  expect(await start(true)).toMatchObject({ ok: false, reason: 'cancelled' });
  await new Promise((r) => setTimeout(r, 50));
  expect((await bridge.character.list()).length).toBe(before);
  expect((await bridge.character.importState()).running).toBe(false);
  const made = await start(false);
  if (!made.ok) throw new Error(made.reason);
  expect((await bridge.agentd.request('GET', `/characters/${made.id}/binding`)).status).toBe(200);
});
