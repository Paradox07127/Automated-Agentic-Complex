// 外观「服装」的「导入外观模组…」键和衣柜最后一格调 character.importOutfit，那一格跟着导入走百分比；导入完「刚导入」横幅落在模组设置或服装最上面；导入的外观在它的说明条上删除。
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { useRoster } from '../../src/data/roster';
import { MOTIONS, STATE_WITH_CAUSES } from '../../src/mock/character';
import { useModTable } from '../../src/pages/character/LookPane';
import { Operator } from '../../src/pages/character/Operator';
import { pageProps } from './operatorPage';
import type { Toast } from '../../src/shell/feedback';
import { outfitImportReason, outfitImportWarning } from '../../src/pages/character/labels';

const noop = () => {};

function use(picker: boolean): AgenticComplexBridge {
  const bridge = createFakeBridge({ surface: 'main', still: true, capabilities: { nativeFilePicker: picker } });
  window.agenticComplex = bridge;
  return bridge;
}

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
});

/** The roster comes from useRoster, as in Page.tsx. */
function Harness({ toast, pane, current }: { toast: Toast; pane: 'look' | 'motion'; current?: string | undefined }) {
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
      pane={pane}
    />
  );
}

/** Opens 外观 on 服装; `show` switches the pane, as the rail does. */
const mount = async (toast: Toast = noop) => {
  const client = createQueryClient();
  const at = (pane: 'look' | 'motion', current?: string) => (
    <QueryClientProvider client={client}>
      <Harness toast={toast} pane={pane} current={current} />
    </QueryClientProvider>
  );
  const ui = render(at('look'));
  await screen.findByRole('group', { name: '外观' });
  return { ...ui, client, show: (pane: 'look' | 'motion', current?: string) => ui.rerender(at(pane, current)) };
};

/** 「导入外观模组…」 right of the wardrobe's title. */
const key = () => screen.findByRole('button', { name: '导入外观模组…' });
/** The wardrobe's last cell. */
const cell = () => document.querySelector('[data-stub="FitAdd"]') as HTMLElement;
const tabOn = (name: string) => screen.getByRole('tab', { name }).getAttribute('aria-selected') === 'true';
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
  it('imports from the key and from the last cell, and offers 删除… for a worn imported appearance only', async () => {
    const bridge = use(true);
    const imp = vi.spyOn(bridge.character, 'importOutfit').mockResolvedValue({ ok: false, reason: 'cancelled' });
    await mount();
    fireEvent.click(await key());
    await waitFor(() => expect(imp).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(cell().getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(cell());
    await waitFor(() => expect(imp).toHaveBeenCalledTimes(2));
    expect(await delOf('夏装')).toBeTruthy();
    expect(await delOf('野外装')).toBeTruthy();
    await wearing('日常');
    expect(screen.queryByRole('button', { name: '删除…' })).toBeNull();
  });

  it('calls character.importOutfit and disables the key while it runs', async () => {
    const bridge = use(true);
    const imp = vi.spyOn(bridge.character, 'importOutfit').mockReturnValue(new Promise(() => {}));
    await mount();
    fireEvent.click(await key());
    expect(imp).toHaveBeenCalledTimes(1);
    const busy = await screen.findByRole('button', { name: /^导入中…/ });
    expect(busy.getAttribute('aria-disabled')).toBe('true');
    expect((await key()).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(busy);
    fireEvent.click(await key());
    expect(imp).toHaveBeenCalledTimes(1);
  });

  it('puts the new appearance on and, when it has mod switches, opens 模组设置 on it under the landed banner', async () => {
    const bridge = use(true);
    vi.spyOn(bridge.character, 'importOutfit').mockResolvedValue({ ok: true, appearance: { id: 'imported_field', name: '野外装' }, warnings: [] });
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

  it('says why in words when outfit_tool refuses the mod', async () => {
    const bridge = use(true);
    vi.spyOn(bridge.character, 'importOutfit').mockRejectedValue({ code: 'unmapped_component', detail: 'unmapped_component:TextureOverrideBody' });
    const toast = vi.fn();
    await mount(toast);
    fireEvent.click(await key());
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        '导入外观失败：模组中的「TextureOverrideBody」无法匹配当前角色模型，可能适用于其他角色；请确认目标角色或更换模组',
        { severity: 'danger' },
      ),
    );
    expect(toast).not.toHaveBeenCalledWith(expect.stringContaining('桌面角色没有给出原因'), expect.anything());
  });

  it('says in words which mesh layout of the mod could not be read', () => {
    for (const name of ['Components.buf', 'VB0']) {
      const words = outfitImportWarning(`layout_invalid:${name}`);
      expect(words).toContain(`「${name}」`);
      expect(words).not.toContain('layout_invalid');
    }
  });

  it('reads her motion graph again after an import and after a remove, whose overlay its package key names', async () => {
    const bridge = use(true);
    await bridge.character.importOutfit();
    const toast = vi.fn();
    const { client } = await mount(toast);
    const kept = () => {
      client.setQueryData(['character', 'motion-graph', 'si'], {});
      client.setQueryData(['character', 'motion-groups', 'si'], {});
    };
    const stale = () => [client.getQueryState(['character', 'motion-graph', 'si'])?.isInvalidated, client.getQueryState(['character', 'motion-groups', 'si'])?.isInvalidated];
    kept();
    fireEvent.click(await delOf('示例外观'));
    fireEvent.click(within(await screen.findByRole('dialog', { name: '删除「示例外观」' })).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('已删除「示例外观」'));
    expect(stale()).toEqual([true, true]);
    kept();
    vi.spyOn(bridge.character, 'importOutfit').mockResolvedValue({ ok: true, appearance: { id: 'imported_field', name: '野外装' }, warnings: [] });
    fireEvent.click(await key());
    await waitFor(() => expect(stale()).toEqual([true, true]));
  });
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const FIELD = { ok: true as const, appearance: { id: 'imported_field', name: '野外装' }, warnings: [] };
type Import = Awaited<ReturnType<AgenticComplexBridge['character']['importOutfit']>>;

describe('角色页 · 导入外观之后', () => {
  it('does not open 模组设置 when putting the new appearance on fails', async () => {
    const bridge = use(true);
    vi.spyOn(bridge.character, 'importOutfit').mockResolvedValue(FIELD);
    vi.spyOn(bridge.avatar, 'setAppearance').mockRejectedValue({ code: 'failed' });
    const read = vi.spyOn(bridge.agentd, 'request');
    const toast = vi.fn();
    await mount(toast);
    fireEvent.click(await key());
    await waitFor(() => expect(toast).toHaveBeenCalledWith('切换外观未完成：角色没有回应，请确认角色在桌面上运行后重试', { severity: 'danger' }));
    await waitFor(() => expect(read.mock.calls.filter(([, path]) => path === '/characters/si/mod-settings').length).toBeGreaterThan(1));
    await Promise.all(read.mock.results.map((r) => r.value));
    await act(async () => {});
    expect(tabOn('服装')).toBe(true);
  });

  it('neither puts it on nor opens the character page after the page is gone', async () => {
    const bridge = use(true);
    const done = deferred<Import>();
    vi.spyOn(bridge.character, 'importOutfit').mockReturnValue(done.promise);
    const wear = vi.spyOn(bridge.avatar, 'setAppearance');
    const ui = await mount();
    fireEvent.click(await key());
    ui.unmount();
    await act(async () => done.resolve(FIELD));
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(wear).not.toHaveBeenCalled();
    expect(window.location.hash).not.toContain('pane=look');
  });

  it('does not put it on the character switched to meanwhile', async () => {
    const bridge = use(true);
    const done = deferred<Import>();
    vi.spyOn(bridge.character, 'importOutfit').mockReturnValue(done.promise);
    const wear = vi.spyOn(bridge.avatar, 'setAppearance');
    const { show } = await mount();
    fireEvent.click(await key());
    show('look', 'voice_a');
    await act(async () => done.resolve(FIELD));
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(wear).not.toHaveBeenCalled();
    expect(window.location.hash).not.toContain('pane=look');
  });

  it('names the shared reason when putting it on is refused with a known code', async () => {
    const bridge = use(true);
    vi.spyOn(bridge.character, 'importOutfit').mockResolvedValue(FIELD);
    vi.spyOn(bridge.avatar, 'setAppearance').mockRejectedValue({ code: 'connection_lost' });
    const toast = vi.fn();
    await mount(toast);
    fireEvent.click(await key());
    await waitFor(() => expect(toast).toHaveBeenCalledWith('切换外观未完成：app 与角色渲染程序的连接中断了，稍后重试；app 会自动重连', { severity: 'danger' }));
  });

  it('stays on 分层 when the user went there while the import ran', async () => {
    const bridge = use(true);
    const done = deferred<Import>();
    vi.spyOn(bridge.character, 'importOutfit').mockReturnValue(done.promise);
    const wear = vi.spyOn(bridge.avatar, 'setAppearance');
    await mount();
    fireEvent.click(await key());
    fireEvent.click(await screen.findByRole('tab', { name: '分层' }));
    await act(async () => done.resolve(FIELD));
    await waitFor(() => expect(wear).toHaveBeenCalledWith('imported_field'));
    await screen.findByRole('tab', { name: '模组开关' });
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(tabOn('分层')).toBe(true);
  });

  it('offers 模组设置 with why and a retry when the table read after the import fails over an older one', async () => {
    const bridge = use(true);
    vi.spyOn(bridge.character, 'importOutfit').mockResolvedValue(FIELD);
    const real = bridge.agentd.request.bind(bridge.agentd);
    let tables = 0;
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
      if (path !== '/characters/si/mod-settings') return real(method, path, body);
      tables += 1;
      // The first read predates the new appearance; the one after its import fails.
      return (tables === 1
        ? { status: 200, body: { character: 'si', package_key: '', schema: '', appearances: {} } }
        : { status: 503, body: null, error: { code: 'offline', detail: 'agentd is unreachable' } }) as never;
    });
    await mount();
    await waitFor(() => expect(tables).toBe(1));
    fireEvent.click(await key());
    fireEvent.click(await screen.findByRole('tab', { name: '模组开关' }));
    const bar = await screen.findByRole('alert');
    expect(bar.textContent).toContain('读取模组设置失败：后台服务未运行');
    expect(within(bar).getByRole('button', { name: '重试' })).toBeTruthy();
  });

  it('reports a reload that fails after a read landed', async () => {
    const bridge = use(true);
    vi.spyOn(bridge.agentd, 'request')
      .mockResolvedValueOnce({ status: 200, body: { character: 'si', package_key: '', schema: '', appearances: {} } } as never)
      .mockResolvedValue({ status: 500, body: null, error: { code: 'http_500' } } as never);
    const { result } = renderHook(() => useModTable('si', true));
    await waitFor(() => expect(result.current.looks).toEqual({}));
    await act(async () => void (await result.current.reload()));
    expect(result.current.failed).toBeTruthy();
  });

  it('reads an unreadable mod table again when 外观 opens again', async () => {
    const bridge = use(true);
    const glow = { settings: [{ id: 'glow', name: '发光', default: 0, values: [{ value: 0, name: '关' }] }] };
    const read = vi.spyOn(bridge.agentd, 'request')
      .mockResolvedValueOnce({ status: 409, body: { error: 'unreadable' }, error: { code: 'unreadable' } } as never)
      .mockResolvedValue({ status: 200, body: { character: 'si', package_key: '', schema: '', appearances: { imported_field: glow } } } as never);
    const { result, rerender } = renderHook(({ on }) => useModTable('si', on), { initialProps: { on: true } });
    await waitFor(() => expect(result.current.unreadable).toBe(true));
    rerender({ on: false });
    rerender({ on: true });
    await waitFor(() => expect(result.current.unreadable).toBe(false));
    expect(read).toHaveBeenCalledTimes(2);
    expect(Object.keys(result.current.looks)).toEqual(['imported_field']);
  });

  it('keeps the newer of two mod-table reads', async () => {
    const bridge = use(true);
    const replies: Array<(id: string) => void> = [];
    vi.spyOn(bridge.agentd, 'request').mockImplementation(
      () =>
        new Promise((r) =>
          replies.push((id) =>
            r({ status: 200, body: { character: 'si', package_key: '', schema: '', appearances: { [id]: { settings: [{ id: 'glow', name: '发光', default: 0, values: [{ value: 0, name: '关' }] }] } } } as never }),
          ),
        ),
    );
    const { result } = renderHook(() => useModTable('si', false));
    let older: Promise<unknown> = Promise.resolve();
    let newer: Promise<unknown> = Promise.resolve();
    act(() => {
      older = result.current.reload();
      newer = result.current.reload();
    });
    await act(async () => {
      replies[1]!('new');
      await newer;
    });
    await act(async () => {
      replies[0]!('old');
      await older;
    });
    expect(Object.keys(result.current.looks)).toEqual(['new']);
  });
});

describe('角色页 · 删除导入的外观', () => {
  /** Opens on 外观, where 删除… sits on the plate while an imported appearance is worn. */
  const onLook = (toast: Toast = noop) => mount(toast);

  it('asks first, then removes it, says so and reads the roster again', async () => {
    const bridge = use(true);
    await bridge.character.importOutfit();
    const remove = vi.spyOn(bridge.character, 'removeOutfit');
    const toast = vi.fn();
    await onLook(toast);
    fireEvent.click(await delOf('示例外观'));
    const dialog = await screen.findByRole('dialog', { name: '删除「示例外观」' });
    expect(dialog.textContent).toContain('模组设置');
    expect(dialog.textContent).toContain('恢复至导入前状态');
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }));
    expect(remove).toHaveBeenCalledWith('si', 'mod_1a2b3c4d');
    await waitFor(() => expect(toast).toHaveBeenCalledWith('已删除「示例外观」'));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^示例外观/ })).toBeNull());
  });

  it('shows the warnings and 删除… of an imported appearance that failed to go on, and deletes that one', async () => {
    const bridge = use(true);
    await bridge.character.importOutfit();
    const remove = vi.spyOn(bridge.character, 'removeOutfit');
    await onLook();
    await wearing('夏装');
    vi.spyOn(bridge.avatar, 'setAppearance').mockRejectedValue({ code: 'failed' });
    fireEvent.click(await screen.findByRole('button', { name: /^示例外观/ }));
    const detail = await screen.findByRole('region', { name: '示例外观' });
    fireEvent.click(within(detail).getByRole('button', { name: /1 处导入提示/ }));
    expect(within(detail).getByRole('list', { name: '「示例外观」导入提示' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '删除…' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: '删除「示例外观」' })).getByRole('button', { name: '删除' }));
    expect(remove).toHaveBeenCalledWith('si', 'mod_1a2b3c4d');
  });

  it('cancel keeps the appearance', async () => {
    const bridge = use(true);
    await bridge.character.importOutfit();
    const remove = vi.spyOn(bridge.character, 'removeOutfit');
    await onLook();
    fireEvent.click(await delOf('示例外观'));
    fireEvent.click(await screen.findByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(remove).not.toHaveBeenCalled();
  });

  it('says why in words when outfit_tool does not remove it', async () => {
    const bridge = use(true);
    await bridge.character.importOutfit();
    vi.spyOn(bridge.character, 'removeOutfit').mockRejectedValue({ code: 'busy', detail: 'another outfit import is running' });
    const toast = vi.fn();
    await onLook(toast);
    fireEvent.click(await delOf('示例外观'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(`删除外观失败：${outfitImportReason('busy', undefined)}`, { severity: 'danger' }));
    expect(screen.getByRole('button', { name: '删除…' }).getAttribute('aria-disabled')).toBeNull();
  });

  it('is disabled while it runs, and so is the import key', async () => {
    const bridge = use(true);
    await bridge.character.importOutfit();
    vi.spyOn(bridge.character, 'removeOutfit').mockReturnValue(new Promise(() => {}));
    await mount();
    fireEvent.click(await delOf('示例外观'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '删除' }));
    expect((await screen.findByRole('button', { name: '删除中…' })).getAttribute('aria-disabled')).toBe('true');
    expect((await delOf('夏装')).getAttribute('aria-disabled')).toBe('true');
    expect((await key()).getAttribute('aria-disabled')).toBe('true');
    expect(document.getElementById((await key()).getAttribute('aria-describedby') ?? '')?.textContent).toBe('删除外观尚未完成');
  });
});

describe('角色页 · 导入外观的提醒', () => {
  it('names the mod part in the layout and approximated-shader warnings, and never shows a code it does not know', () => {
    expect(outfitImportWarning('layout_invalid:VB0')).toBe('模组中「VB0」的模型数据布局说明无法读取，相关模型修改可能未正确应用；可重新下载这个模组后再导入');
    expect(outfitImportWarning('custom_shader_approximated:clip:TextureOverride_Body')).toBe('模组中的「TextureOverride_Body」使用的自定义着色器效果已近似还原，显示可能与原模组略有差异');
    expect(outfitImportWarning('brand_new_warning:Body')).toBe('模组中有一项内容未能按原样导入，显示可能与原模组不同');
  });
});
