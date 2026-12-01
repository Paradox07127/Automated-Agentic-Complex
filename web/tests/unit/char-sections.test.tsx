// 「设定」 placement table (sections.ts) and the shared row list (SettingRows).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEMO_SCHEMA, demoNative } from '../../src/mock/settings';
import { CHAR_SECTIONS, HIDDEN_ROWS, isCharTab, placedTab, tabOf } from '../../src/pages/character/sections';
import { presentTabs, SettingRows } from '../../src/pages/character/SettingRows';
import type { CharTab } from '../../src/pages/character/sections';
import type { Native } from '../../src/pages/settings/native';
import { setDevMode } from '../../src/shell/devMode';

afterEach(cleanup);

const draw = (n: Native, tab: CharTab, over: Partial<Parameters<typeof SettingRows>[0]> = {}) =>
  render(<SettingRows n={n} tab={tab} set={vi.fn()} setMany={vi.fn(async () => true)} pending={new Set()} failed={{}} offline={false} toast={vi.fn()} {...over} />);

/** Web ids of the settings the preview takes: supervisor.ts lookArguments' config keys through settings.ts's id table. */
function previewIds(): Set<string> {
  const electron = resolve(__dirname, '../../../app/electron/src');
  const sup = readFileSync(resolve(electron, 'main/renderer/supervisor.ts'), 'utf8');
  const body = sup.slice(sup.indexOf('export function lookArguments'), sup.indexOf('export function renderArguments'));
  const keys = new Set([...body.matchAll(/(?:flag|option)\('(\w+)'/g)].map((m) => m[1]));
  const table = readFileSync(resolve(electron, 'common/settings.ts'), 'utf8');
  return new Set([...table.matchAll(/\['([\w.]+)', (?:'@character', )?'(\w+)'\]/g)].filter((m) => keys.has(m[2])).map((m) => m[1]!));
}
const shown = (text: string) => screen.queryAllByText(text).length > 0;

describe('sections', () => {
  it('has no repeated row or section id', () => {
    const rows = CHAR_SECTIONS.flatMap((s) => s.rows);
    expect(new Set(rows).size).toBe(rows.length);
    expect(new Set(CHAR_SECTIONS.map((s) => s.id)).size).toBe(CHAR_SECTIONS.length);
  });

  it('places every @character row of the demo schema on a 设定 page, except the hidden ones', () => {
    for (const r of DEMO_SCHEMA.filter((r) => r.group === '@character' && !HIDDEN_ROWS.has(r.id))) expect(placedTab(r.id) !== null, r.id).toBe(true);
    for (const id of HIDDEN_ROWS) expect(placedTab(id), id).toBeNull();
  });

  it('marks 仅桌面 exactly the 画面 sections none of whose rows the preview takes (rnd.closeup goes to the desktop by host link)', () => {
    const look = previewIds();
    expect(look.has('rnd.lightYaw') && look.has('rnd.dof')).toBe(true);
    for (const s of CHAR_SECTIONS.filter((x) => x.tab === 'render')) expect(s.desktopOnly === true, s.title).toBe(s.rows.every((id) => !look.has(id)));
  });

  it('groups 行为 and orders 画面 as approved', () => {
    const titles = (tab: CharTab) => CHAR_SECTIONS.filter((s) => s.tab === tab).map((s) => s.title);
    expect(titles('behavior')).toEqual(['常用', '窗口互动', '触碰与注视', '表现', '桌面浮层']);
    expect(CHAR_SECTIONS.find((s) => s.title === '常用')?.rows).toEqual(['beh.stay', 'beh.framing', 'beh.range', 'avatar_click']);
    expect(CHAR_SECTIONS.find((s) => s.title === '窗口互动')?.rows).toEqual(['beh.depth', 'beh.sit', 'beh.lean', 'beh.push', 'beh.inertia']);
    expect(CHAR_SECTIONS.find((s) => s.title === '表现')?.rows).toEqual(['beh.watch', 'beh.physics', 'beh.face', 'beh.mood']);
    expect(titles('render')).toEqual(['画质与性能', '主光与轮廓', '阴影与景深', '环境光', '镜头', '天气', '场景']);
    expect(CHAR_SECTIONS.find((s) => s.title === '画质与性能')?.rows).toEqual(['rnd.fps', 'rnd.idle', 'rnd.batt', 'rnd.aa', 'rnd.shadow', 'rnd.size']);
  });

  it('falls back on the id prefix', () => {
    expect(tabOf('rnd.outline')).toBe('render');
    expect(tabOf('beh.sit')).toBe('behavior');
    expect(tabOf('avatar_click')).toBe('behavior');
    expect(tabOf('rnd.newThing')).toBe('render');
    expect(tabOf('scn.x')).toBe('render');
    expect(tabOf('zzz')).toBe('behavior');
    expect(placedTab('rnd.newThing')).toBeNull();
    expect(isCharTab('render')).toBe(true);
    expect(isCharTab('look')).toBe(false);
    expect(isCharTab('tune')).toBe(false);
  });
});

describe('SettingRows', () => {
  it('draws 天气 under 天气 and its 强度 only while it rains or snows', async () => {
    const n = await demoNative(null);
    draw(n, 'render');
    const section = screen.getByRole('region', { name: '天气' });
    expect(within(section).getByRole('group', { name: '环境天气' })).toBeTruthy();
    expect(within(section).queryByRole('group', { name: '强度' })).toBeNull();
    cleanup();
    draw({ ...n, saved: { ...n.saved, 'rnd.weather': 'snow' } }, 'render');
    expect(within(screen.getByRole('region', { name: '天气' })).getByRole('group', { name: '强度' })).toBeTruthy();
  });

  it('leaves no 画面 row to 其他', async () => {
    draw(await demoNative(null), 'render');
    expect(screen.queryByRole('region', { name: '其他' })).toBeNull();
  });

  it('draws 主光水平 and 主光俯仰 as one direction ball over ±180° and ±60° by 1°, and saves both values in one go', async () => {
    const n = await demoNative(null);
    const setMany = vi.fn(() => new Promise<boolean>(() => {}));
    draw(n, 'render', { setMany });
    expect(shown('主光源水平角度')).toBe(false);
    const ball = screen.getByRole('slider', { name: '主光方向' });
    expect([ball.getAttribute('aria-valuemin'), ball.getAttribute('aria-valuemax')]).toEqual(['-180', '180']);
    expect(ball.getAttribute('aria-valuetext')).toBe('水平 0°，俯仰 0°');
    fireEvent.keyDown(ball, { key: 'ArrowUp' });
    expect(setMany).toHaveBeenLastCalledWith({ 'rnd.lightYaw': 0, 'rnd.lightPitch': 1 });
    fireEvent.keyDown(ball, { key: 'ArrowRight' });
    expect(setMany).toHaveBeenLastCalledWith({ 'rnd.lightYaw': 1, 'rnd.lightPitch': 1 });
    expect(ball.getAttribute('aria-valuetext')).toBe('水平 1°，俯仰 1°');
    fireEvent.doubleClick(ball);
    expect(setMany).toHaveBeenLastCalledWith({ 'rnd.lightYaw': 0, 'rnd.lightPitch': 0 });
    expect(setMany).toHaveBeenCalledTimes(3);
  });

  it('keeps the direction ball at the ends of its range', async () => {
    const n = await demoNative(null);
    const setMany = vi.fn(async () => true);
    draw({ ...n, saved: { ...n.saved, 'rnd.lightYaw': 180, 'rnd.lightPitch': -60 } }, 'render', { setMany });
    const ball = screen.getByRole('slider', { name: '主光方向' });
    expect(ball.getAttribute('aria-valuetext')).toBe('水平 180°，俯仰 -60°');
    fireEvent.keyDown(ball, { key: 'ArrowRight' });
    fireEvent.keyDown(ball, { key: 'ArrowDown' });
    expect(setMany).not.toHaveBeenCalled();
    fireEvent.keyDown(ball, { key: 'ArrowLeft' });
    expect(setMany).toHaveBeenLastCalledWith({ 'rnd.lightYaw': 179, 'rnd.lightPitch': -60 });
  });

  it('marks a changed row: ↺ puts that row back, the second line names the default; an unchanged row keeps its description', async () => {
    const n = await demoNative(null);
    const set = vi.fn(async () => true);
    draw({ ...n, saved: { ...n.saved, 'rnd.lightStrength': 1.25, 'rnd.lightPitch': 10 } }, 'render', { set });
    const strength = document.getElementById('set-rnd.lightStrength')!;
    expect(strength.hasAttribute('data-changed')).toBe(true);
    expect(within(strength).getByText('默认：100%')).toBeTruthy();
    expect((within(strength).getByRole('slider', { name: '主光源强度' }) as HTMLInputElement).value).toBe('125');
    expect(within(strength).queryByRole('radiogroup')).toBeNull();
    fireEvent.click(within(strength).getByRole('button', { name: '恢复「主光源强度」默认值' }));
    expect(set).toHaveBeenCalledWith('rnd.lightStrength', 1);
    expect(within(document.getElementById('set-rnd.lightYaw')!).getByText('默认：0°（正中）')).toBeTruthy();
    const dof = document.getElementById('set-rnd.dof')!;
    expect(dof.hasAttribute('data-changed')).toBe(false);
    expect(within(dof).queryByRole('button', { name: /恢复/ })).toBeNull();
    expect(within(dof).getByText('半身、近景或镜头放大到脚部出画时，虚化焦点外区域')).toBeTruthy();
  });

  it('draws 主光源强度 as a 25–200 % slider by 5 % whose reading takes a typed value as typed, kept in range', async () => {
    const n = await demoNative(null);
    const set = vi.fn(async () => true);
    draw(n, 'render', { set });
    const strength = document.getElementById('set-rnd.lightStrength')!;
    const range = within(strength).getByRole('slider', { name: '主光源强度' }) as HTMLInputElement;
    expect([range.min, range.max, range.step, range.value]).toEqual(['25', '200', '5', '100']);
    const type = (text: string) => {
      fireEvent.click(within(strength).getByRole('button', { name: /^主光源强度：.*点击输入$/ }));
      const box = within(strength).getByRole('spinbutton');
      fireEvent.change(box, { target: { value: text } });
      fireEvent.keyDown(box, { key: 'Enter' });
    };
    type('137');
    expect(set).toHaveBeenLastCalledWith('rnd.lightStrength', 1.37, false);
    type('250');
    await waitFor(() => expect(set).toHaveBeenLastCalledWith('rnd.lightStrength', 2, false));
  });

  it('tags a row that brings her back with ⟳ 角色, and writes a failed save on its row', async () => {
    const n = await demoNative(null);
    draw(n, 'behavior', { pending: new Set(['beh.face']), failed: { 'beh.sit': '没有保存「坐在窗口顶上」：原生设置服务没有响应' } });
    expect(within(document.getElementById('set-beh.physics')!).getByText('角色')).toBeTruthy();
    expect(within(document.getElementById('set-beh.face')!).getByText('│ 重启后生效')).toBeTruthy();
    expect(within(document.getElementById('set-beh.sit')!).getByText('没有保存「坐在窗口顶上」：原生设置服务没有响应')).toBeTruthy();
  });

  it('keeps the quality rows on 画面 even outside developer mode, and 舞蹈播放 off it', async () => {
    setDevMode(false);
    draw(await demoNative(null), 'render');
    expect(shown('舞蹈播放')).toBe(false);
    expect(shown('角色描边')).toBe(true);
    for (const label of ['2× SSAA', '自阴影精度']) expect(shown(label)).toBe(true);
  });

  it('draws 渲染尺寸 only for the small window and 边缘环境光 only with 环境光照取色 on', async () => {
    const n = await demoNative(null);
    draw({ ...n, saved: { ...n.saved, 'beh.range': 'fullscreen', 'rnd.ambient': 'off' } }, 'render');
    expect([shown('渲染尺寸'), shown('边缘环境光')]).toEqual([false, false]);
    cleanup();
    draw({ ...n, saved: { ...n.saved, 'beh.range': 'window', 'rnd.ambient': 'wallpaper' } }, 'render');
    expect([shown('渲染尺寸'), shown('边缘环境光')]).toEqual([true, true]);
  });

  it('draws no row the schema lacks', async () => {
    const n = await demoNative(null);
    const { ['rnd.outline']: _gone, ...rows } = n.rows;
    draw({ ...n, rows }, 'render');
    expect(shown('角色描边')).toBe(false);
  });

  it('puts an unplaced @character row under 其他', async () => {
    const n = await demoNative(null);
    const rows = { ...n.rows, 'rnd.zz': { id: 'rnd.zz', group: '@character', label: '测试行', kind: 'toggle' as const, default: false, restart: 'none' as const } };
    draw({ ...n, rows }, 'render');
    expect(within(screen.getByRole('region', { name: '其他' })).getAllByText('测试行').length).toBeGreaterThan(0);
  });

  it('leaves speak rows on their own page', async () => {
    draw(await demoNative(null), 'behavior');
    expect(shown('允许坐在窗口顶部')).toBe(true);
    expect(shown('点击角色')).toBe(true);
    expect(shown('语音合成来源')).toBe(false);
  });

  it('draws slider rows in their format and sends at most one change per 1/30 s', async () => {
    const n = await demoNative(null);
    const set = vi.fn(async () => true);
    vi.useFakeTimers();
    try {
      render(<SettingRows n={n} tab="render" set={set} setMany={vi.fn(async () => true)} pending={new Set()} failed={{}} offline={false} toast={vi.fn()} />);
      const yaw = screen.getByRole('slider', { name: '水平旋转' }) as HTMLInputElement;
      expect([yaw.min, yaw.max, yaw.step, yaw.value]).toEqual(['-180', '180', '0.5', '0']);
      for (const v of ['10', '20', '30.5']) fireEvent.change(yaw, { target: { value: v } });
      expect(set.mock.calls).toEqual([['rnd.yaw', 10, false]]);
      expect(yaw.value).toBe('30.5');
      expect(screen.getByRole('button', { name: '水平旋转：30.5°，点击输入' })).toBeTruthy();
      vi.advanceTimersByTime(40);
      expect(set.mock.calls).toEqual([['rnd.yaw', 10, false], ['rnd.yaw', 30.5, false]]);
      const zoom = screen.getByRole('slider', { name: '镜头缩放' }) as HTMLInputElement;
      expect([zoom.min, zoom.max, zoom.step, zoom.value]).toEqual(['100', '400', '5', '100']);
      fireEvent.change(zoom, { target: { value: '250' } });
      expect(set).toHaveBeenLastCalledWith('rnd.zoom', 2.5, false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('puts 展示方式 under 行为 › 常用 and draws only the shown framing\'s camera rows under 镜头', async () => {
    const n = await demoNative(null);
    const ids = () => [...screen.getByRole('region', { name: '镜头' }).querySelectorAll('[data-stub="SRow"]')].map((r) => r.id.slice(4));
    draw(n, 'behavior');
    const common = screen.getByRole('region', { name: '常用' });
    expect(within(within(common).getByRole('radiogroup', { name: '展示方式' })).getAllByRole('radio').map((r) => r.textContent)).toEqual(['全身', '半身']);
    cleanup();
    draw(n, 'render');
    expect(shown('展示方式')).toBe(false);
    expect(ids()).toEqual(['rnd.yaw', 'rnd.pitch', 'rnd.zoom', 'rnd.sway', 'rnd.closeup']);
    cleanup();
    draw({ ...n, saved: { ...n.saved, 'beh.framing': 'bust' } }, 'render');
    expect(ids()).toEqual(['rnd.bustYaw', 'rnd.bustPitch', 'rnd.bustDistance', 'rnd.bustFov']);
    expect(screen.getAllByRole('slider', { name: '水平旋转' })).toHaveLength(1);
    expect(shown('呼吸微动')).toBe(false);
    expect(shown('自动近景切换')).toBe(false);
  });

  it('greys 活动模式 in 半身, which always stays in place', async () => {
    const n = await demoNative(null);
    const set = vi.fn(async () => true);
    draw({ ...n, saved: { ...n.saved, 'beh.framing': 'bust' } }, 'behavior', { set });
    const stay = document.getElementById('set-beh.stay')!;
    expect(stay.getAttribute('aria-disabled')).toBe('true');
    expect(within(stay).getAllByRole('radio').map((r) => r.textContent)).toEqual(['原地停驻', '自由活动']);
    fireEvent.click(within(stay).getByRole('radio', { name: '原地停驻' }));
    expect(set).not.toHaveBeenCalled();
    cleanup();
    draw(n, 'behavior');
    expect(document.getElementById('set-beh.stay')!.hasAttribute('aria-disabled')).toBe(false);
  });

  it('writes the shell\'s status on 展示方式 for a character without 半身', async () => {
    const n = await demoNative(null);
    draw({ ...n, statuses: { 'beh.framing': '当前版本角色暂不支持半身固定模式' } }, 'behavior');
    expect(within(document.getElementById('set-beh.framing')!).getByText('当前版本角色暂不支持半身固定模式')).toBeTruthy();
  });

  it('lists the pages that have a row', async () => {
    expect(presentTabs(await demoNative(null))).toEqual(['behavior', 'render']);
  });

  it('draws 场景模式 as the 展示台 switch at the end of 画面, saving 展示台 or 关闭', async () => {
    const n = await demoNative(null);
    const set = vi.fn(async () => true);
    draw(n, 'render', { set });
    const regions = screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'));
    expect(regions.at(-1)).toBe('场景');
    const stage = document.getElementById('set-scn.mode')!;
    expect(within(stage).queryAllByRole('radio')).toHaveLength(0);
    fireEvent.click(within(stage).getByRole('switch', { name: '展示台' }));
    expect(set).toHaveBeenLastCalledWith('scn.mode', 'stage', undefined);
    cleanup();
    draw({ ...n, saved: { ...n.saved, 'scn.mode': 'stage' } }, 'render', { set });
    const on = document.getElementById('set-scn.mode')!;
    expect(within(on).getByRole('switch', { name: '展示台' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(within(on).getByRole('switch', { name: '展示台' }));
    expect(set).toHaveBeenLastCalledWith('scn.mode', 'off', undefined);
    fireEvent.click(within(on).getByRole('button', { name: '恢复「展示台」默认值' }));
    expect(set).toHaveBeenLastCalledWith('scn.mode', 'off');
  });
});
