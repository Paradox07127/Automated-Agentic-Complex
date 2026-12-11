// The settings controls: NumberField, PresetField, TimeField, and one Switch look.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { demoNative } from '../../src/mock/settings';
import { SettingRows } from '../../src/pages/character/SettingRows';
import { QuietDialog } from '../../src/pages/overview/QuietDialog';
import { SettingsPage } from '../../src/pages/settings/Page';
import { NumberField, parseTime, PresetField, TimeField } from '../../src/ui';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

afterEach(cleanup);

describe('NumberField', () => {
  const commit = (box: HTMLElement, text: string) => {
    fireEvent.change(box, { target: { value: text } });
    fireEvent.blur(box);
  };

  it('keeps − and + out of the Tab order; ↑ ↓ step from the box', () => {
    render(<NumberField label="单价" value={3} min={0} max={1000} />);
    expect(screen.getByRole('button', { name: '减少单价' }).tabIndex).toBe(-1);
    expect(screen.getByRole('button', { name: '增加单价' }).tabIndex).toBe(-1);
  });

  it('saves an empty box as null where the row allows 不限', () => {
    const onChange = vi.fn();
    render(<NumberField label="每日 Token 上限" value={2000} min={1} max={1e12} nullable onChange={onChange} />);
    const box = screen.getByRole('spinbutton', { name: '每日 Token 上限' }) as HTMLInputElement;
    commit(box, '');
    expect(onChange).toHaveBeenLastCalledWith(null);
    cleanup();
    render(<NumberField label="每日 Token 上限" value={null} min={1} max={1e12} nullable onChange={onChange} />);
    expect((screen.getByRole('spinbutton') as HTMLInputElement).placeholder).toBe('不限');
  });

  it('clamps a value out of range and goes back on text that is no number', () => {
    const onChange = vi.fn();
    render(<NumberField label="单价" value={3} min={0} max={1000} onChange={onChange} />);
    const box = screen.getByRole('spinbutton', { name: '单价' }) as HTMLInputElement;
    commit(box, '5000');
    expect(onChange).toHaveBeenLastCalledWith(1000);
    commit(box, '-2');
    expect(onChange).toHaveBeenLastCalledWith(0);
    onChange.mockClear();
    commit(box, 'abc');
    expect(onChange).not.toHaveBeenCalled();
    expect(box.value).toBe('3');
  });

  it('steps with − and +, and with the arrow keys (Shift ×10)', () => {
    const onChange = vi.fn();
    render(<NumberField label="单价" value={3} min={0} max={1000} step={0.5} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: '增加单价' }));
    expect(onChange).toHaveBeenLastCalledWith(3.5);
    fireEvent.click(screen.getByRole('button', { name: '减少单价' }));
    expect(onChange).toHaveBeenLastCalledWith(2.5);
    const box = screen.getByRole('spinbutton', { name: '单价' });
    expect(box.getAttribute('aria-valuenow')).toBe('3');
    fireEvent.keyDown(box, { key: 'ArrowUp', shiftKey: true });
    expect(onChange).toHaveBeenLastCalledWith(8);
  });

  it('with format writes the formatted value and the bare one while typing; with snap steps onto the grid and rounds typed values to it unless freeInput', () => {
    const onChange = vi.fn();
    render(<NumberField label="上下文长度" value={128000} min={4096} max={2_000_000} step={4096} int snap format={(n) => `${Math.round(n / 1000)}k`} onChange={onChange} />);
    const box = screen.getByRole('spinbutton', { name: '上下文长度' }) as HTMLInputElement;
    expect(box.value).toBe('128k');
    expect(box.getAttribute('aria-valuetext')).toBe('128k');
    fireEvent.click(screen.getByRole('button', { name: '增加上下文长度' }));
    expect(onChange).toHaveBeenLastCalledWith(131072);
    fireEvent.click(screen.getByRole('button', { name: '减少上下文长度' }));
    expect(onChange).toHaveBeenLastCalledWith(126976);
    fireEvent.focus(box);
    expect(box.value).toBe('128000');
    onChange.mockClear();
    fireEvent.blur(box);
    expect(onChange).not.toHaveBeenCalled();
    expect(box.value).toBe('128k');
    commit(box, '100000');
    expect(onChange).toHaveBeenLastCalledWith(98304);
    cleanup();
    render(<NumberField label="上下文长度" value={128000} min={4096} max={2_000_000} step={4096} int snap freeInput onChange={onChange} />);
    commit(screen.getByRole('spinbutton'), '100000');
    expect(onChange).toHaveBeenLastCalledWith(100000);
  });

  it('shows min while unread, as the old stepper did; without unread an empty value stays empty', () => {
    render(<NumberField label="费用" value={null} min={0.5} max={20} format={(n) => `$${n.toFixed(2)}`} unread />);
    expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('$0.50');
    cleanup();
    render(<NumberField label="费用" value={null} min={0.5} max={20} />);
    expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('');
  });
});

describe('PresetField', () => {
  const presets = [{ value: '30', label: '30 分钟' }, { value: '60', label: '1 小时' }, { value: 'morning', label: '到明早 7 点' }];

  it('picks a preset, or 自定义 which shows the number box and saves its value', () => {
    const onChange = vi.fn();
    render(<PresetField label="免打扰时长" presets={presets} value="30" min={1} max={1440} unit="分钟" onChange={onChange} />);
    expect(screen.queryByRole('spinbutton')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: '1 小时' }));
    expect(onChange).toHaveBeenLastCalledWith('60');
    fireEvent.click(screen.getByRole('radio', { name: '自定义' }));
    const box = screen.getByRole('spinbutton', { name: '免打扰时长（分钟）' });
    fireEvent.change(box, { target: { value: '95' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith(95);
  });

  it('starts 免打扰 only once 自定义 has minutes, not with the preset picked before', () => {
    const onStart = vi.fn();
    render(<QuietDialog open onClose={vi.fn()} onStart={onStart} />);
    fireEvent.click(screen.getByRole('radio', { name: '30 分钟' }));
    fireEvent.click(screen.getByRole('radio', { name: '自定义' }));
    const go = screen.getByRole('button', { name: '开始免打扰' });
    fireEvent.click(go);
    expect(onStart).not.toHaveBeenCalled();
    const box = screen.getByRole('spinbutton', { name: '免打扰时长（分钟）' });
    fireEvent.change(box, { target: { value: '45' } });
    fireEvent.blur(box);
    fireEvent.click(go);
    expect(onStart).toHaveBeenLastCalledWith(45);
  });

  it('shows 自定义 chosen for a value that is no preset', () => {
    render(<PresetField label="免打扰时长" presets={presets} value={95} min={1} max={1440} unit="分钟" />);
    expect(screen.getByRole('radio', { name: '自定义' }).getAttribute('aria-checked')).toBe('true');
    expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('95');
  });
});

describe('TimeField', () => {
  it('reads 7, 0730 and 7:30; an hour-only row refuses minutes', () => {
    expect(parseTime('7', 'minute')).toBe(7 * 60);
    expect(parseTime('0730', 'minute')).toBe(7 * 60 + 30);
    expect(parseTime('7:30', 'minute')).toBe(7 * 60 + 30);
    expect(parseTime('24:00', 'minute')).toBeNull();
    expect(parseTime('7', 'hour')).toBe(7 * 60);
    expect(parseTime('07:00', 'hour')).toBe(7 * 60);
    expect(parseTime('7:30', 'hour')).toBeNull();
  });

  it('takes 0730 typed into the hour part and moves on to the minutes', () => {
    const onChange = vi.fn();
    render(<TimeField label="时间" value={18 * 60 + 30} onChange={onChange} />);
    const h = screen.getByRole('spinbutton', { name: '时间 时' });
    h.focus();
    for (const key of ['0', '7']) fireEvent.keyDown(h, { key });
    const m = screen.getByRole('spinbutton', { name: '时间 分' });
    expect(document.activeElement).toBe(m);
    for (const key of ['3', '0']) fireEvent.keyDown(m, { key });
    fireEvent.keyDown(m, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith(7 * 60 + 30);
  });

  it.each([
    { precision: 'minute', segment: '时', saved: 18 * 60 + 30, oldPart: 18, desired: 2 * 60 + 30 },
    { precision: 'minute', segment: '分', saved: 18 * 60 + 30, oldPart: 30, desired: 18 * 60 + 2 },
    { precision: 'hour', segment: '时', saved: 9 * 60, oldPart: 9, desired: 2 * 60 },
  ] as const)('starts with a fresh digit after Escape in $precision $segment', ({ precision, segment, saved, oldPart, desired }) => {
    const onChange = vi.fn();
    render(<TimeField label="时间" value={saved} precision={precision} onChange={onChange} />);
    const field = screen.getByRole('spinbutton', { name: `时间 ${segment}` });
    field.focus();
    fireEvent.keyDown(field, { key: '1' });
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(field.getAttribute('aria-valuenow')).toBe(String(oldPart));
    expect(document.activeElement).toBe(field);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: '2' });
    expect(field.getAttribute('aria-valuenow')).toBe('2');
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(onChange.mock.calls).toEqual([[desired]]);
  });

  it('changes the focused part with the arrow keys (Shift ×10) and saves when focus leaves', () => {
    const onChange = vi.fn();
    render(
      <>
        <TimeField label="时间" value={18 * 60 + 30} onChange={onChange} />
        <button type="button">外面</button>
      </>,
    );
    const h = screen.getByRole('spinbutton', { name: '时间 时' });
    const m = screen.getByRole('spinbutton', { name: '时间 分' });
    fireEvent.keyDown(h, { key: 'ArrowUp' });
    expect(h.getAttribute('aria-valuenow')).toBe('19');
    fireEvent.keyDown(m, { key: 'ArrowDown', shiftKey: true });
    expect(m.getAttribute('aria-valuenow')).toBe('20');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.blur(m, { relatedTarget: screen.getByRole('button', { name: '外面' }) });
    expect(onChange).toHaveBeenLastCalledWith(19 * 60 + 20);
  });

  it('shows only the hour part on an hour-only row and refuses a pasted time with minutes', () => {
    const onChange = vi.fn();
    render(<TimeField label="简报生成时间" precision="hour" value={9 * 60} onChange={onChange} />);
    expect(screen.queryByRole('spinbutton', { name: '简报生成时间 分' })).toBeNull();
    const h = screen.getByRole('spinbutton', { name: '简报生成时间 时' });
    fireEvent.paste(h, { clipboardData: { getData: () => '7:30' } });
    fireEvent.keyDown(h, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.paste(h, { clipboardData: { getData: () => '21' } });
    fireEvent.keyDown(h, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith(21 * 60);
  });

  it('opens hour and minute columns to pick from', () => {
    const onChange = vi.fn();
    render(<TimeField label="时间" value={18 * 60 + 30} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: '选择时间' }));
    const pop = screen.getByRole('dialog', { name: '选择时间' });
    expect(within(pop).getAllByRole('option')).toHaveLength(24 + 60);
    fireEvent.click(within(screen.getByRole('listbox', { name: '时间 时' })).getByRole('option', { name: '07' }));
    fireEvent.click(within(screen.getByRole('listbox', { name: '时间 分' })).getByRole('option', { name: '45' }));
    expect(onChange).toHaveBeenLastCalledWith(7 * 60 + 45);
  });
});

describe('Switch', () => {
  it('draws a two-option 关闭 / on row of 角色 › 设定 as a switch, other two-option rows as segments', async () => {
    const demo = await demoNative(null);
    const n = { ...demo, saved: { ...demo.saved, 'beh.range': 'window' } };
    const set = vi.fn(async () => true);
    render(<SettingRows n={n} tab="render" set={set} setMany={vi.fn(async () => true)} pending={new Set()} failed={{}} offline={false} toast={vi.fn()} />);
    const dof = screen.getByRole('switch', { name: '景深效果' });
    expect(dof.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(dof);
    expect(set).toHaveBeenLastCalledWith('rnd.dof', 'closeup', undefined);
    expect(screen.getByRole('switch', { name: '自动近景切换' })).toBeTruthy();
    expect(screen.getByText('总览任务进行时')).toBeTruthy();
    cleanup();
    render(<SettingRows n={n} tab="behavior" set={set} setMany={vi.fn(async () => true)} pending={new Set()} failed={{}} offline={false} toast={vi.fn()} />);
    expect(screen.getByRole('radiogroup', { name: '活动范围' })).toBeTruthy();
  });
});

describe('设置 › 通用 › 外观', () => {
  it('draws 界面缩放 and 磨砂强度 as sliders that keep a typed value', async () => {
    pluginsOn();
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    await pluginsSaved();
    const router = createRouter({ routeTree: createRootRoute({ component: SettingsPage }), history: createMemoryHistory({ initialEntries: ['/?still=1&group=general'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const zoom = await screen.findByRole('slider', { name: '界面缩放' });
    expect(zoom.getAttribute('aria-valuenow')).toBe('100');
    expect(screen.getByRole('slider', { name: '磨砂强度' }).getAttribute('aria-valuenow')).toBe('55');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^界面缩放：100%/ })));
    const box = screen.getByRole('spinbutton');
    fireEvent.change(box, { target: { value: '113' } });
    await act(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    expect(screen.getByRole('slider', { name: '界面缩放' }).getAttribute('aria-valuenow')).toBe('113');
    pluginsReset();
    delete window.agenticComplex;
  });
});
