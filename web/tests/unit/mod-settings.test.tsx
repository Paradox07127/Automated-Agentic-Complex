// 角色页「外观 → 模组设置」: the current appearance's switches from agentd's mod-settings table, one row each under its category, set through avatar.modSettings.set.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { CharacterEntry, AgenticComplexBridge } from '../../src/bridge/protocol';
import { CHARACTER_LOOKS } from '../../src/mock/fixtures';
import { MOTIONS, STATE_WITH_CAUSES } from '../../src/mock/character';
import { Operator } from '../../src/pages/character/Operator';
import { pageProps } from './operatorPage';
import { isDisabled } from './dom';
import { WithQuery } from './withQuery';

const noop = () => {};
let bridge: AgenticComplexBridge;

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  delete (Element.prototype as Partial<Element>).scrollIntoView;
  window.location.hash = '';
  vi.restoreAllMocks();
});

const si: CharacterEntry = { id: 'si', name: '示例乙', en: 'SI', active: true, voice: true, appearances: CHARACTER_LOOKS.si ?? [] };

function Op({ toast = noop }: { toast?: (m: string) => void }) {
  return (
    <Operator
      {...pageProps}
      roster={[si]}
      current="si"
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

const mods = () => screen.getByRole('group', { name: '模组设置' });
/** A setting's stepper: the row (the shared SRow) is a group of the same name around it. */
const control = (name: string, scope = mods()) => within(scope).getAllByRole('group', { name }).find((g) => g.getAttribute('data-stub') !== 'SRow')!;
/** The value a stepper shows, or its menu's caption. */
const shown = (name: string) => (control(name).querySelector('[data-value]') ?? control(name).querySelector('[aria-haspopup]'))?.textContent;
/** A 显示 / 隐藏 setting's 开 / 关 switch. */
const toggle = (name: string) => within(mods()).getByRole('switch', { name });
/** Is the switch on, which is the setting's 显示 value. */
const showing = (name: string) => toggle(name).getAttribute('aria-checked') === 'true';
const arrow = (name: string, dir: '上一个' | '下一个') => within(mods()).getByRole('button', { name: `${name}：${dir}` }) as HTMLButtonElement;
const row = (id: string) => mods().querySelector(`[data-mod-setting="${id}"]`) as HTMLElement;
/** Waits for `check` and for the row's send to answer: a key pressed while one runs is ignored. */
const settled = (id: string, check: () => void) => waitFor(() => (check(), expect(row(id).hasAttribute('data-busy')).toBe(false)));

async function wear(appearance: string) {
  await bridge.avatar.setAppearance(appearance);
  render(<Op />, { wrapper: WithQuery });
  // The 模组 tab shows up once the table names this appearance.
  fireEvent.click(await screen.findByRole('tab', { name: '模组开关' }));
  await screen.findByRole('group', { name: '模组设置' });
}

describe('角色页 · 模组设置', () => {
  it('sends the appearance\'s whole set once per step', async () => {
    const set = vi.spyOn(bridge.avatar.modSettings, 'set');
    await wear('imported_summer');
    fireEvent.click(arrow('裙长', '下一个'));
    await waitFor(() => expect(set).toHaveBeenCalledTimes(1));
    expect(set).toHaveBeenCalledWith({ character: 'si', appearance: 'imported_summer', values: { skirt: 1, color: 0 } });
    await waitFor(() => expect(shown('裙长')).toBe('短'));
  });

  it('changes nothing and offers a retry while the stored values cannot be read', async () => {
    const get = vi.spyOn(bridge.avatar.modSettings, 'get').mockRejectedValueOnce({ code: 'failed', detail: 'config.json' });
    const set = vi.spyOn(bridge.avatar.modSettings, 'set');
    await bridge.avatar.setAppearance('imported_summer');
    render(<Op />, { wrapper: WithQuery });
    fireEvent.click(await screen.findByRole('tab', { name: '模组开关' }));
    const bar = await screen.findByRole('alert');
    expect(bar.textContent).toContain('读取模组设置失败：角色没有回应，请确认角色在桌面上运行后重试');
    expect(isDisabled(arrow('裙长', '下一个'))).toBe(true);
    // The dot reads 只读 like its words, not 一致.
    expect(document.querySelector('[data-sync]')?.getAttribute('data-sync')).toBe('ro');
    fireEvent.click(arrow('裙长', '下一个'));
    expect(set).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(within(bar).getByRole('button', { name: '重试' })));
    expect(get).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(isDisabled(arrow('裙长', '下一个'))).toBe(false));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('goes back to the old value and says why when the set fails', async () => {
    vi.spyOn(bridge.avatar.modSettings, 'set').mockRejectedValueOnce({ code: 'failed', detail: 'invalid' });
    await wear('imported_summer');
    fireEvent.click(arrow('配色', '下一个'));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '「配色」未能更改：角色不接受这项设置（这套外观可能不支持这个组合），已还原为「原色」');
    expect(shown('配色')).toBe('原色');
  });
});

describe('角色页 · 模组设置分组', () => {
  it('draws a 显示 / 隐藏 setting as one switch, on exactly when the value is its 显示 value, whatever the value order', async () => {
    const set = vi.spyOn(bridge.avatar.modSettings, 'set');
    await wear('imported_field');
    expect(showing('外套')).toBe(true);
    expect(showing('手套')).toBe(false);
    // 背包 lists 隐藏 first.
    expect(showing('背包')).toBe(true);
    expect(shown('Hair Color')).toBe('Black');
    fireEvent.click(toggle('手套'));
    await waitFor(() => expect(set).toHaveBeenCalledWith(expect.objectContaining({ appearance: 'imported_field', values: expect.objectContaining({ gloves: 0 }) })));
    await waitFor(() => expect(showing('手套')).toBe(true));
    // Off on 背包 sends its 隐藏 value, which comes first.
    await waitFor(() => expect(toggle('背包').getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(toggle('背包'));
    await waitFor(() => expect(set).toHaveBeenLastCalledWith(expect.objectContaining({ appearance: 'imported_field', values: expect.objectContaining({ bag: 0 }) })));
    await waitFor(() => expect(showing('背包')).toBe(false));
  });

  it('恢复默认 on a group header puts only that group back on its defaults, in one set', async () => {
    await bridge.avatar.modSettings.set({ character: 'si', appearance: 'imported_field', values: { jacket: 1, gloves: 0, bag: 0, tint: 2, ponytail: 0, glow: 0 } });
    const set = vi.spyOn(bridge.avatar.modSettings, 'set');
    const toast = vi.fn();
    await bridge.avatar.setAppearance('imported_field');
    render(<Op toast={toast} />, { wrapper: WithQuery });
    fireEvent.click(await screen.findByRole('tab', { name: '模组开关' }));
    await screen.findByRole('group', { name: '模组设置' });
    const reset = (group: string) => within(within(mods()).getByRole('group', { name: group })).getByRole('button', { name: '恢复默认' });
    expect(isDisabled(reset('发型'))).toBe(true);
    expect(document.getElementById(reset('发型').getAttribute('aria-describedby') ?? '')?.textContent).toBe('已是默认');
    fireEvent.click(reset('衣服'));
    await waitFor(() => expect(set).toHaveBeenCalledTimes(1));
    expect(set).toHaveBeenCalledWith({ character: 'si', appearance: 'imported_field', values: { glow: 0, tint: 2, jacket: 0, bag: 0, ponytail: 0, gloves: 1 } });
    await waitFor(() => expect(toast).toHaveBeenCalledWith('「衣服」已恢复默认'));
    expect(showing('外套')).toBe(true);
    expect(showing('背包')).toBe(false);
    expect(isDisabled(reset('衣服'))).toBe(true);
    expect(isDisabled(reset('道具'))).toBe(false);
  });
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
type SetReply = Awaited<ReturnType<AgenticComplexBridge['avatar']['modSettings']['set']>>;
const top = () => mods().querySelector('[data-mod-top]') as HTMLElement;

describe('角色页 · 模组设置的状态行', () => {
  it('runs every change asked while one is applied, in order, once it answers', async () => {
    const reply = deferred<SetReply>();
    const set = vi.spyOn(bridge.avatar.modSettings, 'set').mockReturnValueOnce(reply.promise);
    await wear('imported_summer');
    fireEvent.click(arrow('裙长', '下一个'));
    fireEvent.click(arrow('配色', '下一个'));
    row('color').focus();
    fireEvent.keyDown(row('color'), { key: 'ArrowRight' });
    expect(set).toHaveBeenCalledTimes(1);
    await act(async () => reply.resolve({ values: { skirt: 1, color: 0 }, adjusted: [] }));
    await waitFor(() => expect(set).toHaveBeenCalledTimes(3));
    expect(set.mock.calls.map(([a]) => [a.values.skirt, a.values.color])).toEqual([
      [1, 0],
      [1, 1],
      [1, 2],
    ]);
    await settled('color', () => expect(shown('配色')).toBe('白'));
  });

  it('全部恢复默认 sends every switch on its default in one set, and is off while all are', async () => {
    await bridge.avatar.modSettings.set({ character: 'si', appearance: 'imported_field', values: { jacket: 1, tint: 2, bag: 1, gloves: 1, ponytail: 0, glow: 0 } });
    const set = vi.spyOn(bridge.avatar.modSettings, 'set');
    await wear('imported_field');
    const all = within(top()).getByRole('button', { name: '全部恢复默认' });
    expect(all.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(all);
    await waitFor(() => expect(set).toHaveBeenCalledTimes(1));
    expect(set).toHaveBeenCalledWith({ character: 'si', appearance: 'imported_field', values: { glow: 0, tint: 0, jacket: 0, bag: 1, ponytail: 0, gloves: 1 } });
    await waitFor(() => expect(all.getAttribute('aria-disabled')).toBe('true'));
  });
});

describe('角色页 · 模组设置的对比、回滚和按键', () => {
  it('offers 对比 back to the value before the last change, and flips A / B on each press', async () => {
    const set = vi.spyOn(bridge.avatar.modSettings, 'set');
    await wear('imported_summer');
    expect(within(row('skirt')).queryByRole('button', { name: /对比/ })).toBeNull();
    fireEvent.click(arrow('裙长', '下一个'));
    await waitFor(() => expect(shown('裙长')).toBe('短'));
    fireEvent.click(await within(row('skirt')).findByRole('button', { name: '对比「长」' }));
    await waitFor(() => expect(shown('裙长')).toBe('长'));
    fireEvent.click(await within(row('skirt')).findByRole('button', { name: '对比「短」' }));
    await waitFor(() => expect(shown('裙长')).toBe('短'));
    expect(set.mock.calls.map(([a]) => a.values.skirt)).toEqual([1, 0, 1]);
  });

  it('bars a failed change right under its row, and 再试一次 sends the same change again', async () => {
    const set = vi.spyOn(bridge.avatar.modSettings, 'set').mockRejectedValueOnce({ code: 'failed' });
    await wear('imported_summer');
    fireEvent.click(arrow('配色', '下一个'));
    const alert = await screen.findByRole('alert');
    expect(row('color').hasAttribute('data-fail')).toBe(true);
    expect(row('color').nextElementSibling?.contains(alert)).toBe(true);
    // A change that did not land leaves no 对比 to the value it never left.
    expect(within(row('color')).queryByRole('button', { name: /对比/ })).toBeNull();
    fireEvent.click(within(row('color').nextElementSibling as HTMLElement).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(shown('配色')).toBe('黑'));
    expect(set.mock.calls.map(([a]) => a.values.color)).toEqual([1, 1]);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
