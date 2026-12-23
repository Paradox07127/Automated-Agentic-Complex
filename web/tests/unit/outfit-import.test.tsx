import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { useRoster } from '../../src/data/roster';
import { MOTIONS, STATE_WITH_CAUSES } from '../../src/mock/character';
import { Operator } from '../../src/pages/character/Operator';
import { pageProps } from './operatorPage';
import type { Toast } from '../../src/shell/feedback';

const noop = () => {};

const FIELD = { ok: true as const, appearance: { id: 'imported_field', name: '野外装' }, warnings: [] };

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
  return (
    <Operator
      {...pageProps}
      roster={list.data}
      current={cur}
      sw={{ state: { phase: 'idle' }, request: noop, retry: noop, dismiss: noop }}
      offline={false}
      backoff={null}
      onRestart={noop}
      actions={MOTIONS}
      motionsError={null}
      onRetryMotions={noop}
      charState={STATE_WITH_CAUSES}
      toast={toast}
      pane="look"
    />
  );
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

describe('角色页 · 导入外观', () => {
  it('puts the new appearance on and, when it has mod switches, opens 模组设置 on it under the landed banner', async () => {
    vi.spyOn(bridge.character, 'importOutfit').mockResolvedValue(FIELD);
    const wear = vi.spyOn(bridge.avatar, 'setAppearance');
    await mount();
    fireEvent.click(await key());
    await waitFor(() => expect(wear).toHaveBeenCalledWith('imported_field'));
    await waitFor(() => expect(window.location.hash).toContain('pane=look'));
    const tab = await screen.findByRole('tab', { name: '模组开关' });
    expect(tab.getAttribute('aria-selected')).toBe('true');
    expect(await screen.findByRole('group', { name: '模组设置' })).toBeTruthy();
    expect(screen.getByText(/已导入/).closest('[role="status"]')?.textContent).toContain('已导入「野外装」，已按类别整理 6 个开关项');
    fireEvent.click(screen.getByRole('tab', { name: '服装' }));
    expect((await look('野外装')).getByRole('button', { pressed: true })).toBeTruthy();
    // The banner belongs to 模组设置 while she wears it.
    expect(screen.queryByText(/已导入/)).toBeNull();
  });

  it('does not put it on the character switched to meanwhile', async () => {
    let done!: (r: typeof FIELD) => void;
    vi.spyOn(bridge.character, 'importOutfit').mockReturnValue(new Promise((r) => (done = r)));
    const wear = vi.spyOn(bridge.avatar, 'setAppearance');
    const { become } = await mount();
    fireEvent.click(await key());
    become('voice_a');
    await act(async () => done(FIELD));
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(wear).not.toHaveBeenCalled();
    expect(window.location.hash).not.toContain('pane=look');
  });
});

it('reads her motion graph again after an import and after a remove, whose overlay its package key names', async () => {
  await bridge.character.importOutfit();
  const { client } = await mount();
  const keys = ['motion-graph', 'motion-groups'].map((name) => ['character', name, 'si']);
  const stale = async (act: () => Promise<unknown>) => {
    for (const k of keys) client.setQueryData(k, {});
    await act();
    await waitFor(() => expect(keys.map((k) => client.getQueryState(k)?.isInvalidated)).toEqual([true, true]));
  };
  await stale(async () => {
    fireEvent.click(await delOf('示例外观'));
    fireEvent.click(within(await screen.findByRole('dialog', { name: '删除「示例外观」' })).getByRole('button', { name: '删除' }));
  });
  vi.spyOn(bridge.character, 'importOutfit').mockResolvedValue(FIELD);
  await stale(async () => fireEvent.click(await key()));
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
    await bridge.character.importOutfit();
    const remove = vi.spyOn(bridge.character, 'removeOutfit');
    const toast = vi.fn();
    await mount(toast);
    fireEvent.click(await delOf('示例外观'));
    fireEvent.click(await screen.findByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '删除…' }));
    const dialog = await screen.findByRole('dialog', { name: '删除「示例外观」' });
    expect(dialog.textContent).toContain('模组设置');
    expect(dialog.textContent).toContain('恢复至导入前状态');
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }));
    expect(remove).toHaveBeenCalledWith('si', 'mod_1a2b3c4d');
    await waitFor(() => expect(toast).toHaveBeenCalledWith('已删除「示例外观」'));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^示例外观/ })).toBeNull());
  });
});
