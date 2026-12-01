// The settings controls: Slider (free typed value, Shift ×10), NumberField, PresetField, TimeField, and one Switch look.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
import { NumberField, parseTime, PresetField, Slider, Switch, TimeField } from '../../src/ui';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

afterEach(cleanup);

const css = (f: string) => readFileSync(resolve(__dirname, '../../src/ui', f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

describe('Slider', () => {
  it('keeps a typed value between steps instead of rounding it', () => {
    const onChange = vi.fn();
    const { rerender } = render(<Slider label="大小" value={100} min={50} max={200} step={5} unit="%" onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: /大小：100%/ }));
    const box = screen.getByRole('spinbutton');
    fireEvent.change(box, { target: { value: '137' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith(137);
    rerender(<Slider label="大小" value={137} min={50} max={200} step={5} unit="%" onChange={onChange} />);
    expect(screen.getByRole('slider', { name: '大小' }).getAttribute('aria-valuenow')).toBe('137');
  });

  it('moves one step on an arrow and ten steps on Shift+arrow, clamped to the range', () => {
    const onChange = vi.fn();
    render(<Slider label="大小" value={100} min={50} max={200} step={5} onChange={onChange} />);
    const s = screen.getByRole('slider', { name: '大小' });
    fireEvent.keyDown(s, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith(105);
    fireEvent.keyDown(s, { key: 'ArrowRight', shiftKey: true });
    expect(onChange).toHaveBeenLastCalledWith(150);
    fireEvent.keyDown(s, { key: 'ArrowLeft', shiftKey: true });
    expect(onChange).toHaveBeenLastCalledWith(50);
  });

  it('opens the readout box with a digit typed on the slider', () => {
    render(<Slider label="大小" value={100} min={50} max={200} step={5} />);
    fireEvent.keyDown(screen.getByRole('slider', { name: '大小' }), { key: '1' });
    expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('1');
  });
});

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
  it('draws one look: the settings capsule, in a normal or a compact size', () => {
    render(<Switch checked label="启用" />);
    const sw = screen.getByRole('switch', { name: '启用' });
    expect(sw.getAttribute('data-variant')).toBeNull();
    expect(sw.getAttribute('data-size')).toBe('normal');
    const sheet = css('Switch.module.css');
    expect(sheet).not.toMatch(/data-variant/);
    expect(sheet).not.toMatch(/--knob-w:\s*58px/);
  });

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
    expect(screen.getByRole('radiogroup', { name: '渲染尺寸' })).toBeTruthy();
  });
});

describe('设置 › 显示 › 外观', () => {
  it('draws 界面缩放 and 磨砂强度 as sliders that keep a typed value', async () => {
    pluginsOn();
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    await pluginsSaved();
    const router = createRouter({ routeTree: createRootRoute({ component: SettingsPage }), history: createMemoryHistory({ initialEntries: ['/?still=1&group=display'] }) });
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
