// The import window for the user's own model: consent, cancel, failure, the switch offered but not made, a rebuild, dropped files.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HeldFile, HeldModel } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { usePackageImport, type ImportOptions } from '../../src/pages/character/PackageImport';
import { CharacterPage } from '../../src/pages/character/Page';
import { importReason } from '../../src/pages/character/importText';
import { setNavRouter } from '../../src/shell/nav';
import { ToastHost } from '../../src/shell/toast';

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
  delete window.agenticComplex;
  window.location.hash = '';
  vi.restoreAllMocks();
});

function Harness({ toast, options }: { toast: () => void; options: ImportOptions }) {
  const flow = usePackageImport(toast, () => {}, options);
  return (
    <>
      <button type="button" onClick={() => flow.start()}>开始</button>
      {flow.node}
    </>
  );
}

type Request = { step: string; task?: string };
/** Opens the window on `file`; `start` answers its conversion. */
async function open(file: HeldFile, start: (r: Request) => unknown = () => ({ ok: true, id: 'box', name: '方块', leftOut: [] })) {
  const calls = vi.spyOn(bridge.character, 'import').mockImplementation((async (r: Request) =>
    r.step === 'inspect' ? { ok: true, task: 't1', files: [file], packages: [] } : r.step === 'cancel' ? { ok: true } : start(r)) as never);
  const toast = vi.fn(), onSwitch = vi.fn();
  render(<Harness toast={toast} options={{ current: { id: 'si', name: '祀' }, onSwitch }} />);
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
  return { calls, toast, onSwitch };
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

it('names the cause it knows, and keeps the tool\'s words for one it does not', () => {
  expect(importReason({ code: 'unsupported_model:missing_bone', detail: 'hips,head' }).text).not.toMatch(/hips|head/);
  expect(importReason({ code: 'unsupported_model:accessor', detail: 'bufferView 3' })).toEqual({ text: '这个文件读不了', raw: 'accessor: bufferView 3' });
});

async function page(url: string) {
  window.location.hash = `#${url}`;
  const router = createRouter({ routeTree: createRootRoute({ component: CharacterPage }), history: createMemoryHistory({ initialEntries: [url] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <ToastHost />
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return screen.findByRole('button', { name: '全部角色' });
}

it('reads the files dropped on the page, and those dropped on her by their token', async () => {
  const calls = vi.spyOn(bridge.character, 'import');
  const all = await page('/character?still=1&import=tok');
  await waitFor(() => expect(calls).toHaveBeenCalledWith({ step: 'inspect', drop: 'tok' }, undefined));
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
