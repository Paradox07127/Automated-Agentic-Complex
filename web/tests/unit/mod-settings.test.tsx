// 角色页「外观 → 模组设置」: the current appearance's switches from agentd's mod-settings table, one row each under its category, set through avatar.modSettings.set.
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from '../../src/i18n';
import { MOD_SETTINGS } from '../../src/mock/fixtures';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { useModTable } from '../../src/pages/character/LookPane';
import type { OperatorProps } from '../../src/pages/character/Operator';
import { toast as pushToast, ToastHost } from '../../src/shell/toast';
import { OperatorPage } from './operatorPage';
import { isDisabled, whyOff } from './dom';
import { pluginsReset, setPlugins } from './plugins';
import { WithQuery } from './withQuery';

let bridge: AgenticComplexBridge;

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  delete (Element.prototype as Partial<Element>).scrollIntoView;
  window.location.hash = '';
  vi.restoreAllMocks();
});

const mods = () => screen.getByRole('group', { name: '模组设置' });
/** A switch's choice among its values. */
const choice = (row: string, value: string) => within(within(mods()).getByRole('radiogroup', { name: row })).getByRole('radio', { name: value });
const pick = (row: string, value: string) => fireEvent.click(choice(row, value));
const chosen = (row: string) => within(within(mods()).getByRole('radiogroup', { name: row })).getByRole('radio', { checked: true }).textContent;
/** Is the 显示 / 隐藏 setting's switch on, which is its 显示 value. */
const showing = (name: string) => within(mods()).getByRole('switch', { name }).getAttribute('aria-checked') === 'true';
type SetReply = Awaited<ReturnType<AgenticComplexBridge['avatar']['modSettings']['set']>>;

async function wear(appearance: string, toast?: OperatorProps['toast']) {
  await bridge.avatar.setAppearance(appearance);
  render(<OperatorPage pane="look" {...(toast && { toast })} />, { wrapper: WithQuery });
  // The 模组 tab shows up once the table names this appearance.
  fireEvent.click(await screen.findByRole('tab', { name: '模组开关' }));
  await screen.findByRole('group', { name: '模组设置' });
}

describe('角色页 · 模组设置', () => {
  it('reads the table again after a later read failed: at once, then when 外观 opens again', async () => {
    const table = { appearances: { summer: { settings: [{ id: 'coat', name: '外套', category: 'clothing', default: 1, values: [] }] } } };
    const get = vi.spyOn(bridge.agentd, 'request').mockResolvedValue({ status: 200, body: table } as never);
    const { result, rerender } = renderHook(({ on }) => useModTable('si', on), { initialProps: { on: true } });
    await waitFor(() => expect(Object.keys(result.current.looks)).toEqual(['summer']));
    get.mockResolvedValue({ status: 503, body: {} } as never);
    await act(async () => void (await result.current.reload()));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    expect(result.current.failed).not.toBeNull();
    get.mockResolvedValue({ status: 200, body: { appearances: { ...table.appearances, winter: table.appearances.summer } } } as never);
    rerender({ on: false });
    rerender({ on: true });
    await waitFor(() => expect(Object.keys(result.current.looks)).toEqual(['summer', 'winter']));
    expect([result.current.failed, get.mock.calls.length]).toEqual([null, 4]);
  });

  it('changes nothing while the stored values cannot be read, without a retry key, and reads them again when the tab opens again', async () => {
    const get = vi.spyOn(bridge.avatar.modSettings, 'get').mockRejectedValueOnce({ code: 'failed', detail: '与角色的连接已断开' });
    const set = vi.spyOn(bridge.avatar.modSettings, 'set');
    await bridge.avatar.setAppearance('imported_summer');
    render(<OperatorPage pane="look" />, { wrapper: WithQuery });
    fireEvent.click(await screen.findByRole('tab', { name: '模组开关' }));
    const bar = await screen.findByRole('alert');
    expect(bar.textContent).toContain('读取模组设置失败：与角色的连接已断开');
    expect([isDisabled(choice('裙长', '短')), whyOff(choice('裙长', '短'))]).toEqual([true, '与角色的连接已断开']);
    pick('裙长', '短');
    expect(set).not.toHaveBeenCalled();
    expect(within(bar).queryByRole('button')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: '服装' }));
    await waitFor(() => expect(screen.queryByRole('group', { name: '模组设置' })).toBeNull());
    fireEvent.click(screen.getByRole('tab', { name: '模组开关' }));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(isDisabled(choice('裙长', '短'))).toBe(false));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('恢复默认 on a group header puts only that group back on its defaults, in one set', async () => {
    await bridge.avatar.modSettings.set({ character: 'si', appearance: 'imported_field', values: { jacket: 1, gloves: 0, bag: 0, tint: 2, ponytail: 0, glow: 0 } });
    const set = vi.spyOn(bridge.avatar.modSettings, 'set');
    const toast = vi.fn();
    await wear('imported_field', toast);
    const reset = (group: string) => within(within(mods()).getByRole('region', { name: group })).getByRole('button', { name: '恢复默认' });
    expect(isDisabled(reset('发型'))).toBe(true);
    expect(document.getElementById(reset('发型').getAttribute('aria-describedby') ?? '')?.textContent).toBe('已是默认');
    fireEvent.click(reset('衣服'));
    await waitFor(() => expect(set).toHaveBeenCalledTimes(1));
    expect(set).toHaveBeenCalledWith({ character: 'si', appearance: 'imported_field', values: expect.objectContaining({ glow: 0, tint: 2, jacket: 0, bag: 0, ponytail: 0, gloves: 1 }) });
    await waitFor(() => expect(toast).toHaveBeenCalledWith('「衣服」已恢复默认'));
    expect(showing('外套')).toBe(true);
    expect(showing('背包')).toBe(false);
    expect(isDisabled(reset('衣服'))).toBe(true);
    expect(isDisabled(reset('道具'))).toBe(false);
  });

  it('replaces a saved value the current package no longer offers with its default when sending a change', async () => {
    vi.spyOn(bridge.avatar.modSettings, 'get').mockResolvedValue({ appearances: { imported_field: { tint: 2, glow: 5, bag: 9 } } });
    const set = vi.spyOn(bridge.avatar.modSettings, 'set');
    const toast = vi.fn();
    await wear('imported_field', toast);
    fireEvent.click(within(mods()).getByRole('switch', { name: '外套' }));
    await waitFor(() => expect(set).toHaveBeenCalledTimes(1));
    expect(set).toHaveBeenCalledWith({
      character: 'si',
      appearance: 'imported_field',
      values: expect.objectContaining({ jacket: 1, tint: 2, glow: 0, bag: 1 }),
    });
    await waitFor(() => expect(toast).toHaveBeenCalledWith('「外套」已调整为「隐藏」'));
  });

  it('lets the user say beside each switch whether the garment can be pulled off, one without a switch by its place', async () => {
    const set = vi.spyOn(bridge.avatar.modSettings, 'set');
    const toast = vi.fn();
    await wear('imported_field', toast);
    const clothes = within(within(mods()).getByRole('region', { name: '衣服' }));
    const lit = (name: string) => clothes.getByRole('button', { name: `${name} · 衣装互动` }).getAttribute('aria-pressed');
    expect(clothes.getAllByRole('group').map((row) => row.textContent)).toHaveLength(4);
    expect(['外套', '手套', '左手臂上的衣物', '左手臂上的衣物 2'].map(lit)).toEqual(['true', 'true', 'true', 'true']);
    fireEvent.click(within(clothes.getByRole('group', { name: '外套' })).getByRole('button', { name: '外套 · 衣装互动' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('「外套」已调整为「不可互动」'));
    expect(set.mock.calls[0]?.[0].values).toMatchObject({ pull_jacket: 1, pull_gloves: 0, jacket: 0 });
    expect([lit('外套'), lit('手套'), showing('外套')]).toEqual(['false', 'true', true]);
    act(() => setPlugins({ 'plugins.garment_pull': false }));
    const hand = clothes.getByRole('button', { name: '手套 · 衣装互动' });
    expect([isDisabled(hand), whyOff(hand)]).toEqual([true, '已关闭：请在「功能」开启「衣装互动」']);
  });

  it('puts all back on from the top and reads the switches again, only where the look has garments', async () => {
    const putOn = vi.spyOn(bridge.avatar, 'putOn').mockImplementation(async () => {
      await bridge.avatar.modSettings.set({ character: 'si', appearance: 'imported_field', values: { jacket: 0 } });
    });
    await bridge.avatar.modSettings.set({ character: 'si', appearance: 'imported_field', values: { jacket: 1 } });
    const toast = vi.fn();
    await wear('imported_field', toast);
    await waitFor(() => expect(showing('外套')).toBe(false));
    fireEvent.click(within(mods()).getByRole('button', { name: '恢复着装' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('着装已恢复'));
    expect([putOn.mock.calls.length, showing('外套')]).toEqual([1, true]);
    cleanup();
    await wear('imported_summer');
    expect(within(mods()).queryByRole('button', { name: '恢复着装' })).toBeNull();
  });

  it('marks the group whose setting is off its default', async () => {
    await wear('imported_summer');
    const marked = () => within(within(mods()).getByRole('group', { name: '跳到类别' })).queryAllByRole('button', { name: /已改/ }).length;
    expect(marked()).toBe(0);
    pick('裙长', '短');
    await waitFor(() => expect(marked()).toBe(1));
  });

  it('runs every change asked while one is applied, in order, once it answers', async () => {
    let reply!: (v: SetReply) => void;
    const set = vi.spyOn(bridge.avatar.modSettings, 'set').mockReturnValueOnce(new Promise((r) => (reply = r)));
    await wear('imported_summer');
    pick('裙长', '短');
    await waitFor(() => expect(set).toHaveBeenCalledTimes(1));
    pick('配色', '黑');
    pick('配色', '白');
    await waitFor(() => expect(chosen('配色')).toBe('白'));
    expect(set).toHaveBeenCalledTimes(1);
    await act(async () => reply({ values: { skirt: 1, color: 0 }, adjusted: [] }));
    await waitFor(() => expect(set).toHaveBeenCalledTimes(3));
    expect(set.mock.calls.map(([a]) => [a.values.skirt, a.values.color])).toEqual([
      [1, 0],
      [1, 1],
      [1, 2],
    ]);
    await waitFor(() => expect(chosen('配色')).toBe('白'));
  });

  it('puts a failed change back and says why', async () => {
    const toast = vi.fn();
    await wear('imported_summer', toast);
    pick('裙长', '短');
    await waitFor(() => expect(toast).toHaveBeenCalledOnce());
    vi.spyOn(bridge.avatar.modSettings, 'set').mockRejectedValueOnce({ code: 'failed', detail: '与角色的连接已断开' });
    pick('配色', '黑');
    await waitFor(() => expect(toast).toHaveBeenCalledWith('「配色」未能更改：与角色的连接已断开，已还原为「原色」', { severity: 'danger', about: ['mod:si:imported_summer:color'] }));
    await waitFor(() => expect(chosen('配色')).toBe('原色'));
  });

  it('keeps the notice of a change that failed while another row is saved, until that change is', async () => {
    vi.spyOn(bridge.avatar.modSettings, 'set').mockRejectedValueOnce({ code: 'failed', detail: '与角色的连接已断开' });
    await wear('imported_summer', pushToast);
    render(<ToastHost />);
    const notice = () => screen.queryByText(/^「配色」未能更改/);
    pick('配色', '黑');
    await waitFor(() => expect(notice()).not.toBeNull());
    pick('裙长', '短');
    await screen.findByText(/^「裙长」/);
    expect(notice()).not.toBeNull();
    pick('配色', '黑');
    await waitFor(() => expect(notice()).toBeNull());
  });

  it.each([
    ['of a new package', [{ value: 0 }, { value: 1, hidden: true }], [{ value: 0 }, { value: 1 }]],
    ['of a package imported before', [{ value: 0, name: '显示' }, { value: 1, name: '隐藏' }], [{ value: 0, name: '选项 1' }, { value: 1, name: '选项 2' }]],
  ])('words the values the mod does not name %s in the display language, and keeps its own names', async (_, part, plain) => {
    const look = MOD_SETTINGS.si!.imported_field!;
    const kept = look.settings;
    look.settings = [
      { id: 'jacket', name: 'Jacket', default: 0, values: part },
      { id: 'glow', name: 'Glow', default: 0, values: plain },
      { id: 'tint', name: '配色', default: 0, values: [{ value: 0, name: '黑' }, { value: 1, name: '白' }] },
    ];
    await i18next.changeLanguage('en');
    try {
      const toast = vi.fn();
      await bridge.avatar.setAppearance('imported_field');
      render(<OperatorPage pane="look" toast={toast} />, { wrapper: WithQuery });
      fireEvent.click(await screen.findByRole('tab', { name: 'Mod Switches' }));
      fireEvent.click(await screen.findByRole('switch', { name: 'Jacket', checked: true }));
      await waitFor(() => expect(toast).toHaveBeenCalledWith('Set “Jacket” to “Hidden”'));
      const words = (name: string) => within(screen.getByRole('radiogroup', { name })).getAllByRole('radio').map((o) => o.textContent);
      expect(words('Glow')).toEqual(['Option 1', 'Option 2']);
      expect(words('配色')).toEqual(['黑', '白']);
    } finally {
      cleanup();
      await i18next.changeLanguage('zh-Hans');
      look.settings = kept;
    }
  });
});
