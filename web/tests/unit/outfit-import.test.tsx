import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { useRoster } from '../../src/data/roster';
import { OperatorPage } from './operatorPage';
import type { Toast } from '../../src/shell/feedback';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { CharacterPage } from '../../src/pages/character/Page';
import { setNavRouter } from '../../src/shell/nav';

const noop = () => {};

const FIELD = { ok: true as const, appearance: { id: 'imported_field', name: '野外装' }, warnings: ['setting_fixed:glow'] };
/** The fake's own sample appearance, imported. */
const importSample = async () => {
  const held = await bridge.character.import({ step: 'inspect' }, [new File([], 'Mod')]);
  if (held.ok) await bridge.character.import({ step: 'start', task: held.task, index: 0, as: 'outfit', character: 'si' });
};

let bridge: AgenticComplexBridge;
beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
});

/** The roster comes from useRoster, as in Page.tsx. */
function Harness({ toast, current }: { toast: Toast; current?: string | undefined }) {
  const list = useRoster(true);
  if (!list.data) return null;
  const cur = current ?? list.data.find((c) => c.active)?.id ?? list.data[0]?.id ?? '';
  return <OperatorPage roster={list.data} current={cur} toast={toast} pane="look" />;
}

/** Opens 外观 on 服装; `become` switches the character. */
const mount = async (toast: Toast = noop) => {
  const client = createQueryClient();
  const at = (current?: string) => (
    <QueryClientProvider client={client}>
      <Harness toast={toast} current={current} />
    </QueryClientProvider>
  );
  const ui = render(at());
  await screen.findByRole('group', { name: '外观' });
  return { client, become: (id: string) => ui.rerender(at(id)) };
};

/** 「导入外观模组…」 right of the wardrobe's title. */
const key = () => screen.findByRole('button', { name: '导入外观模组…' });
/** An appearance cell of the wardrobe. */
const look = async (name: string) => within((await screen.findByRole('button', { name: new RegExp(`^${name}`) })).closest('[data-look]') as HTMLElement);
/** Puts `name` on from its cell and waits for its detail. */
const wearing = async (name: string) => {
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${name}`) }));
  return screen.findByRole('region', { name: `当前穿着：${name}` });
};
/** 删除… on the plate under the wardrobe, once `name` is worn. */
const delOf = async (name: string) => {
  await wearing(name);
  return screen.getByRole('button', { name: '删除…' });
};

/** The character page; its import window opens on one mod folder and answers its start with `done`. */
const page = async (done: Promise<typeof FIELD>) => {
  const inspect = vi.spyOn(bridge.character, 'import').mockImplementation((async (r: { step: string }) =>
    r.step === 'inspect' ? { ok: true, task: 't1', files: [{ index: 0, file: 'Mod', kind: 'outfit', also: [], model: null, error: null }], packages: [] } : done) as never);
  const router = createRouter({ routeTree: createRootRoute({ component: CharacterPage }), history: createMemoryHistory({ initialEntries: ['/?still=1&pane=look'] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  fireEvent.click(await key());
  fireEvent.click(within(await screen.findByRole('dialog', { name: '导入「Mod」' })).getByRole('button', { name: '导入' }));
  return inspect;
};

describe('角色页 · 导入外观', () => {
  it('imports through the window, puts the new appearance on and opens its 模组设置 with what the mod left out', async () => {
    const wear = vi.spyOn(bridge.avatar, 'setAppearance');
    const inspect = await page(Promise.resolve(FIELD));
    expect(inspect).toHaveBeenNthCalledWith(1, { step: 'inspect', folder: false }, undefined);
    await waitFor(() => expect(wear).toHaveBeenCalledWith('imported_field'));
    const tab = await screen.findByRole('tab', { name: '模组开关' });
    expect(tab.getAttribute('aria-selected')).toBe('true');
    expect(await screen.findByRole('group', { name: '模组设置' })).toBeTruthy();
    expect(screen.getByText(/已导入/).closest('[role="status"]')?.textContent).toContain('已导入「野外装」，已按类别整理 6 个开关项');
    expect(screen.getByRole('list', { name: /野外装/ }).textContent).toContain('导入后已固定，不能切换');
    fireEvent.click(screen.getByRole('tab', { name: '服装' }));
    expect((await look('野外装')).getByRole('button', { pressed: true })).toBeTruthy();
    // The banner belongs to 模组设置 while she wears it.
    expect(screen.queryByText(/已导入/)).toBeNull();
  });

  it('leaves the user where they went once they hid the running import', async () => {
    let done!: (r: typeof FIELD) => void;
    const wear = vi.spyOn(bridge.avatar, 'setAppearance');
    await page(new Promise((r) => (done = r)));
    fireEvent.click(within(await screen.findByRole('dialog', { name: '正在导入「Mod」' })).getAllByRole('button').at(-1)!);
    await act(async () => done(FIELD));
    await waitFor(() => expect(wear).toHaveBeenCalledWith('imported_field'));
    expect(screen.getByRole('tab', { name: '服装' }).getAttribute('aria-selected')).toBe('true');
  });
});

it('reads her motion graph again after a remove, whose overlay its package key names', async () => {
  await importSample();
  const { client } = await mount();
  const keys = ['motion-graph', 'motion-groups'].map((name) => ['character', name, 'si']);
  for (const k of keys) client.setQueryData(k, {});
  fireEvent.click(await delOf('示例外观'));
  fireEvent.click(within(await screen.findByRole('dialog', { name: '删除「示例外观」' })).getByRole('button', { name: '删除' }));
  await waitFor(() => expect(keys.map((k) => client.getQueryState(k)?.isInvalidated)).toEqual([true, true]));
});

describe('角色页 · 需要原来的模组文件夹', () => {
  it('keeps an outfit her package lacks in the wardrobe, cannot wear it, and puts it on once its folder is chosen', async () => {
    window.location.hash = '#/character?outfit=waiting';
    window.agenticComplex = bridge = createFakeBridge({ surface: 'main', still: true });
    const wear = vi.spyOn(bridge.avatar, 'setAppearance'), folder = vi.spyOn(bridge.character, 'outfitFolder');
    await mount();
    fireEvent.click(await screen.findByRole('button', { name: /^水墨外观/ }));
    const plate = within(screen.getByRole('region', { name: '水墨外观' }));
    expect(plate.getByText('需要原来的模组文件夹')).toBeTruthy();
    expect(plate.getByRole('button', { name: '删除…' })).toBeTruthy();
    expect(wear).not.toHaveBeenCalled();
    fireEvent.click(plate.getByRole('button', { name: '选择文件夹…' }));
    await waitFor(() => expect(wear).toHaveBeenCalledWith('mod_ink'));
    expect(folder).toHaveBeenCalledWith('si', 'mod_ink');
  });
});

describe('角色页 · 删除导入的外观', () => {
  it('asks first, then removes it, says so and reads the roster again', async () => {
    await importSample();
    const remove = vi.spyOn(bridge.character, 'removeOutfit');
    const toast = vi.fn();
    await mount(toast);
    fireEvent.click(await delOf('示例外观'));
    fireEvent.click(await screen.findByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '删除…' }));
    const dialog = await screen.findByRole('dialog', { name: '删除「示例外观」' });
    expect(dialog.textContent).toContain('模组设置');
    expect(dialog.textContent).toContain('撤销');
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }));
    expect(remove).toHaveBeenCalledWith('si', 'mod_1a2b3c4d');
    await waitFor(() => expect(toast).toHaveBeenCalledWith('已删除「示例外观」'));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^示例外观/ })).toBeNull());
  });
});
