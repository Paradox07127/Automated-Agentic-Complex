// 行为 and 画面 placement table (sections.ts) and the shared row list (SettingRows).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { demoNative } from '../../src/mock/settings';
import { CHAR_SECTIONS, HIDDEN_ROWS, placedTab, tabOf } from '../../src/pages/character/sections';
import { withScenes } from '../../src/pages/character/settings';
import { SettingRows } from '../../src/pages/character/SettingRows';
import type { CharTab } from '../../src/pages/character/sections';
import type { Native } from '../../src/pages/settings/native';
import { setDevMode } from '../../src/shell/devMode';

afterEach(cleanup);

const draw = (n: Native, tab: CharTab, over: Partial<Parameters<typeof SettingRows>[0]> = {}) =>
  render(<SettingRows n={n} tab={tab} set={vi.fn()} setMany={vi.fn(async () => true)} pending={new Set()} offline={false} toast={vi.fn()} {...over} />);

const shown = (text: string) => screen.queryAllByText(text).length > 0;

/** The @character row ids of app/electron/src/common/settings.ts: its registry rows grouped @character, then CHARACTER_ROWS. */
function shellCharacterRows(): string[] {
  const src = readFileSync(resolve(__dirname, '../../../app/electron/src/common/settings.ts'), 'utf8');
  const from = src.indexOf('const CHARACTER_ROWS');
  const table = src.slice(from, src.indexOf('];', from));
  return [...src.matchAll(/\['([\w.]+)', '@character', '\w+'\]/g), ...table.matchAll(/\['([\w.]+)', '\w+'\]/g)].map((m) => m[1]!);
}

describe('sections', () => {
  it('has no repeated row or section id', () => {
    const rows = CHAR_SECTIONS.flatMap((s) => s.rows);
    expect(new Set(rows).size).toBe(rows.length);
    expect(new Set(CHAR_SECTIONS.map((s) => s.id)).size).toBe(CHAR_SECTIONS.length);
  });

  it('places every @character row of the shell\'s schema in 行为 or 画面, except the hidden ones', () => {
    const ids = shellCharacterRows();
    expect(ids.length).toBeGreaterThan(40);
    for (const id of ids.filter((id) => !HIDDEN_ROWS.has(id))) expect(placedTab(id) !== null, id).toBe(true);
    for (const id of HIDDEN_ROWS) expect(placedTab(id), id).toBeNull();
  });

  it('falls back on the id prefix', () => {
    expect(tabOf('rnd.outline')).toBe('render');
    expect(tabOf('beh.sit')).toBe('behavior');
    expect(tabOf('avatar_click')).toBe('behavior');
    expect(tabOf('rnd.newThing')).toBe('render');
    expect(tabOf('scn.x')).toBe('render');
    expect(tabOf('zzz')).toBe('behavior');
    expect(placedTab('rnd.newThing')).toBeNull();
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

  it('draws 主光水平 and 主光俯仰 as one direction ball over ±180° and ±60° by 1°, and saves both values in one go', async () => {
    const n = await demoNative(null);
    const setMany = vi.fn(() => new Promise<boolean>(() => {}));
    draw(n, 'render', { setMany });
    expect(shown('主光源水平角度')).toBe(false);
    const ball = screen.getByRole('slider', { name: '主光方向' });
    expect([ball.getAttribute('aria-valuemin'), ball.getAttribute('aria-valuemax')]).toEqual(['-180', '180']);
    expect(ball.getAttribute('aria-valuetext')).toBe('水平 0°，俯仰 0°');
    fireEvent.keyDown(ball, { key: 'ArrowUp' });
    expect(setMany).toHaveBeenLastCalledWith({ 'rnd.lightYaw': 0, 'rnd.lightPitch': 1 }, '主光方向');
    fireEvent.keyDown(ball, { key: 'ArrowRight' });
    expect(setMany).toHaveBeenLastCalledWith({ 'rnd.lightYaw': 1, 'rnd.lightPitch': 1 }, '主光方向');
    expect(ball.getAttribute('aria-valuetext')).toBe('水平 1°，俯仰 1°');
    fireEvent.doubleClick(ball);
    expect(setMany).toHaveBeenLastCalledWith({ 'rnd.lightYaw': 0, 'rnd.lightPitch': 0 }, '主光方向');
    expect(setMany).toHaveBeenCalledTimes(3);
  });

  it('takes a typed angle for each axis of the direction ball, kept in range, with the other axis as it is', async () => {
    const n = await demoNative(null);
    const setMany = vi.fn(async () => true);
    draw({ ...n, saved: { ...n.saved, 'rnd.lightPitch': 10 } }, 'render', { setMany });
    const light = within(document.getElementById('set-rnd.lightYaw')!);
    fireEvent.click(light.getByRole('button', { name: '水平：0°，点击输入' }));
    const yaw = screen.getByRole('spinbutton', { name: '水平（-180–180）' });
    fireEvent.change(yaw, { target: { value: '37.5' } });
    fireEvent.keyDown(yaw, { key: 'Enter' });
    expect(setMany).toHaveBeenLastCalledWith({ 'rnd.lightYaw': 37.5, 'rnd.lightPitch': 10 }, '主光方向');
    fireEvent.click(light.getByRole('button', { name: '俯仰：10°，点击输入' }));
    const pitch = screen.getByRole('spinbutton', { name: '俯仰（-60–60）' });
    fireEvent.change(pitch, { target: { value: '75' } });
    fireEvent.blur(pitch);
    expect(setMany).toHaveBeenLastCalledWith({ 'rnd.lightYaw': 37.5, 'rnd.lightPitch': 60 }, '主光方向');
    fireEvent.click(light.getByRole('button', { name: '俯仰：60°，点击输入' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: '俯仰（-60–60）' }), { target: { value: '5' } });
    fireEvent.keyDown(screen.getByRole('spinbutton', { name: '俯仰（-60–60）' }), { key: 'Escape' });
    expect(setMany).toHaveBeenCalledTimes(2);
  });

  it('names 帧率上限 60 fps with no 默认 mark', async () => {
    const n = await demoNative(null);
    const options = ['120', '60', '45', '30'].map((v) => ({ value: v, label: `${v} fps` }));
    draw({ ...n, rows: { ...n.rows, 'rnd.fps': { ...n.rows['rnd.fps']!, options } } }, 'render');
    const fps = document.getElementById('set-rnd.fps')!;
    expect(within(fps).getByRole('button', { name: '帧率上限' }).textContent).toBe('60 fps');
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
    expect(setMany).toHaveBeenLastCalledWith({ 'rnd.lightYaw': 179, 'rnd.lightPitch': -60 }, '主光方向');
  });

  it('draws a row off its default like any other: its own line, no mark and no ↺', async () => {
    const n = await demoNative(null);
    draw({ ...n, saved: { ...n.saved, 'rnd.lightStrength': 1.25, 'rnd.dof': 'closeup' } }, 'render');
    const light = document.getElementById('set-rnd.lightYaw')!;
    const strength = document.getElementById('set-rnd.lightStrength')!;
    expect(light.contains(strength)).toBe(true);
    expect((within(strength).getByRole('slider', { name: '主光源强度' }) as HTMLInputElement).value).toBe('125');
    expect(within(light).getByText('拖动圆点调整主光方向，双击归位')).toBeTruthy();
    const dof = document.getElementById('set-rnd.dof')!;
    expect(within(dof).getByText('半身、近景或镜头放大到脚部出画时，虚化焦点外区域')).toBeTruthy();
    expect(screen.queryByText('已改动')).toBeNull();
    expect(screen.queryByRole('button', { name: /恢复「/ })).toBeNull();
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
    await waitFor(() => expect(set).toHaveBeenLastCalledWith('rnd.lightStrength', 1.37));
    type('250');
    await waitFor(() => expect(set).toHaveBeenLastCalledWith('rnd.lightStrength', 2));
  });

  it('tags a row that brings her back with ⟳ 角色 only while its save waits, and says it in the ⓘ', async () => {
    const n = await demoNative(null);
    draw(n, 'behavior', { pending: new Set(['beh.face']) });
    expect(document.getElementById('set-beh.physics')!.querySelector('[data-stub="EffectTag"]')).toBeNull();
    expect(document.getElementById('set-beh.physics')!.textContent).toContain('修改后须重启角色生效');
    expect(within(document.getElementById('set-beh.face')!).getByText('│ 重启后生效')).toBeTruthy();
  });

  it('draws the enhanced physics switch and 衣物轻盈度 under 头发与衣物物理模拟, greyed while what they refine is off', async () => {
    const n = await demoNative(null);
    draw(n, 'behavior');
    const physics = document.getElementById('set-beh.physics')!;
    const enhanced = document.getElementById('set-beh.importedPhysics')!;
    const lightness = document.getElementById('set-beh.clothLightness')!;
    expect(physics.compareDocumentPosition(enhanced) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(enhanced.compareDocumentPosition(lightness) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(enhanced).getByText('舞蹈与动作复刻的增强物理')).toBeTruthy();
    expect(within(enhanced).getByText('播放 MMD 舞蹈、生成动作和动作复刻时，衣服和头发不穿进身体、自然下垂，并随动作晃动')).toBeTruthy();
    expect(enhanced.textContent).toContain('只影响导入的舞蹈和动作，角色自带动作不变；会多用少量 CPU');
    expect(within(lightness).getByText('越高，衣服和飘带越容易被动作带起、飘得越久')).toBeTruthy();
    const slider = within(lightness).getByRole('slider', { name: '衣物轻盈度' }) as HTMLInputElement;
    expect([slider.min, slider.max, slider.step, slider.value]).toEqual(['0', '100', '5', '0']);
    expect(enhanced.hasAttribute('aria-disabled')).toBe(false);
    expect(lightness.hasAttribute('aria-disabled')).toBe(false);
    for (const [saved, held] of [[{ 'beh.physics': false }, ['true', 'true']], [{ 'beh.importedPhysics': false }, [null, 'true']]] as const) {
      cleanup();
      draw({ ...n, saved: { ...n.saved, ...saved } }, 'behavior');
      expect(['beh.importedPhysics', 'beh.clothLightness'].map((id) => document.getElementById(`set-${id}`)!.getAttribute('aria-disabled')), JSON.stringify(saved)).toEqual(held);
    }
  });

  it('keeps 画质总档 and all of 自定义\'s rows on 画面 outside developer mode, and 舞蹈播放 off it', async () => {
    setDevMode(false);
    const n = await demoNative(null);
    draw({ ...n, saved: { ...n.saved, 'rnd.quality': 'custom' } }, 'render');
    expect(shown('舞蹈播放')).toBe(false);
    expect(shown('角色描边')).toBe(true);
    for (const label of ['画质总档', '画面增强', '贴图分辨率', '自阴影精度', '纹理过滤']) expect(shown(label), label).toBe(true);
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

  it('draws slider rows in their format and sends the value a slider rests at, once', async () => {
    const n = await demoNative(null);
    const set = vi.fn(async () => true);
    vi.useFakeTimers();
    try {
      render(<SettingRows n={n} tab="render" set={set} setMany={vi.fn(async () => true)} pending={new Set()} offline={false} toast={vi.fn()} />);
      const zoom = screen.getByRole('slider', { name: '镜头缩放' }) as HTMLInputElement;
      for (const v of ['150', '200', '250']) fireEvent.change(zoom, { target: { value: v } });
      vi.advanceTimersByTime(200);
      expect(set).not.toHaveBeenCalled();
      expect(zoom.value).toBe('250');
      vi.advanceTimersByTime(300);
      expect(set.mock.calls).toEqual([['rnd.zoom', 2.5]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('puts 展示方式 under 行为 › 常用 and draws only the shown framing\'s camera rows under 镜头, its angle as one direction ball', async () => {
    const n = await demoNative(null);
    const ids = () => [...screen.getByRole('region', { name: '镜头' }).querySelectorAll('[data-stub="SRow"]')].map((r) => r.id.slice(4));
    draw(n, 'behavior');
    const common = screen.getByRole('region', { name: '常用' });
    expect(within(within(common).getByRole('radiogroup', { name: '展示方式' })).getAllByRole('radio').map((r) => r.textContent)).toEqual(['全身', '半身']);
    cleanup();
    setDevMode(true);
    draw(n, 'render');
    expect(shown('展示方式')).toBe(false);
    expect(ids()).toContain('rnd.yaw');
    expect(ids()).not.toContain('rnd.pitch');
    expect(screen.getByRole('slider', { name: '镜头角度' }).getAttribute('aria-valuetext')).toBe('水平 0°，俯仰 0°');
    expect(ids().some((id) => id.startsWith('rnd.bust'))).toBe(false);
    cleanup();
    draw({ ...n, saved: { ...n.saved, 'beh.framing': 'bust' } }, 'render');
    expect(ids()).toContain('rnd.bustYaw');
    expect(ids()).toEqual(expect.arrayContaining(['rnd.bustHead', 'rnd.bustSize', 'rnd.bustRise', 'rnd.bustEdge']));
    expect(ids().every((id) => id.startsWith('rnd.bust'))).toBe(true);
    expect(ids()).not.toContain('rnd.bustPitch');
    expect(screen.getAllByRole('slider', { name: '镜头角度' })).toHaveLength(1);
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

  it('saves a scene and its mode together and can turn it off without a showcase', async () => {
    const source = await demoNative(null);
    source.rows['scn.id'] = { ...source.rows['scn.id']!, kind: 'select', options: [{ value: 'a', label: '入口' }, { value: 'b', label: '临窗' }] };
    const n = withScenes(source, false)!;
    const setMany = vi.fn(async () => true);
    const open = () => fireEvent.click(within(document.getElementById('set-scn.mode')!).getByRole('button', { name: '场景模式' }));
    draw(n, 'render', { setMany });
    open();
    expect(screen.queryByRole('option', { name: '展示台' })).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: '临窗' }));
    expect(setMany).toHaveBeenCalledWith({ 'scn.mode': 'box', 'scn.id': 'b' }, '场景模式');
    cleanup();
    draw({ ...n, saved: { ...n.saved, 'scn.mode': 'box', 'scn.id': 'b' } }, 'render', { setMany });
    expect(screen.getByText('临窗')).toBeTruthy();
    open();
    fireEvent.click(screen.getByRole('option', { name: '关闭' }));
    expect(setMany).toHaveBeenLastCalledWith({ 'scn.mode': 'off', 'scn.id': '' }, '场景模式');
  });

  it('draws 场景运镜 as a switch with its three sliders shut under 更多, greyed unless a 3D scene shows', async () => {
    const n = await demoNative(null);
    const set = vi.fn(async () => true);
    const scene = { ...n.saved, 'plugins.scene_studio': true, 'scn.mode': 'box', 'scn.id': 'inn' };
    draw({ ...n, saved: scene }, 'render', { set });
    const motion = document.getElementById('set-scn.motion')!;
    expect(motion.hasAttribute('aria-disabled')).toBe(false);
    expect(within(motion).getByText('场景里镜头缓慢推近拉远，并轻轻跟随角色')).toBeTruthy();
    expect(document.getElementById('set-scn.motionAmount')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /更多/ }));
    for (const [id, range] of [['scn.motionAmount', ['0', '100', '5', '100']], ['scn.motionSpeed', ['25', '200', '5', '100']], ['scn.follow', ['0', '100', '5', '50']]] as const) {
      const slider = within(document.getElementById(`set-${id}`)!).getByRole('slider') as HTMLInputElement;
      expect([slider.min, slider.max, slider.step, slider.value], id).toEqual(range);
    }
    fireEvent.click(within(motion).getByRole('switch'));
    expect(set).toHaveBeenCalledWith('scn.motion', false);
    for (const saved of [{ ...scene, 'plugins.scene_studio': false }, { ...scene, 'scn.mode': 'off' }, { ...scene, 'scn.mode': 'stage' }]) {
      cleanup();
      draw({ ...n, saved }, 'render');
      expect(document.getElementById('set-scn.motion')!.getAttribute('aria-disabled')).toBe('true');
    }
  });

  it('keeps a missing scene recoverable', async () => {
    const source = await demoNative(null);
    source.saved['scn.mode'] = 'box';
    source.saved['scn.id'] = 'gone';
    const n = withScenes(source, false)!;
    const setMany = vi.fn(async () => true);
    draw(n, 'render', { setMany });
    expect(screen.getByText('找不到所选场景，请重新选择')).toBeTruthy();
    expect(screen.getByRole('button', { name: '场景模式' }).hasAttribute('disabled')).toBe(false);
  });

  it('draws 场景模式 as the 展示台 switch under 外观, saving 展示台 or 关闭', async () => {
    const n = await demoNative(null);
    const set = vi.fn(async () => true);
    draw(n, 'render', { set });
    const stage = document.getElementById('set-scn.mode')!;
    expect(within(screen.getByRole('group', { name: '外观' })).getByRole('region', { name: '场景' }).contains(stage)).toBe(true);
    expect(within(stage).queryAllByRole('radio')).toHaveLength(0);
    fireEvent.click(within(stage).getByRole('switch', { name: '展示台' }));
    expect(set).toHaveBeenLastCalledWith('scn.mode', 'stage');
    cleanup();
    draw({ ...n, saved: { ...n.saved, 'scn.mode': 'stage' } }, 'render', { set });
    const on = document.getElementById('set-scn.mode')!;
    expect(within(on).getByRole('switch', { name: '展示台' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(within(on).getByRole('switch', { name: '展示台' }));
    expect(set).toHaveBeenLastCalledWith('scn.mode', 'off');
  });

  it('says why 调整镜头 failed in words, without the shell\'s code', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    // A refusal reaches the page as the shim's Error: `code: detail` with both fields on it.
    vi.spyOn(bridge.app, 'action').mockRejectedValue(Object.assign(new Error('not_implemented: adjust_camera'), { code: 'not_implemented', detail: 'adjust_camera' }));
    const toast = vi.fn();
    draw(await demoNative(null), 'render', { toast });
    fireEvent.click(screen.getByRole('button', { name: '调整镜头' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('调整镜头未完成：当前版本暂不支持', { severity: 'danger' }));
    delete window.agenticComplex;
  });
});
