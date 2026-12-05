// 画质总档 (settings.ts): a tier writes 2× SSAA, 自阴影精度 and 锐化; one of those changed alone makes it 自定义; a first launch
// starts at the machine's tier.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { current, firstQuality, gpuDevices, machineQuality, planSave, rowById, type SettingValue } from '../src/common/settings.ts';

const ULTRA = { render_quality: 'ultra', render_ssaa: true, render_shadow: '1024', render_sharpen: 0 };

test('画质总档 and 锐化 are character rows: 极高, 高, 中, 低 and 自定义; 锐化 0–1, 0 by default, restarts her', () => {
  const quality = rowById('rnd.quality')!.item, sharpen = rowById('rnd.sharpen')!.item;
  assert.deepEqual([quality.key, quality.control], ['render_quality', { kind: 'dropdown', value: 'ultra',
    options: [['ultra', '极高'], ['high', '高'], ['medium', '中'], ['low', '低'], ['custom', '自定义']] }]);
  assert.deepEqual([sharpen.key, sharpen.control, sharpen.restart],
    ['render_sharpen', { kind: 'slider', min: 0, max: 1, step: 0.05, format: 'percent', value: 0 }, 'avatar']);
});

test('a tier writes its three rows and restarts her', () => {
  assert.deepEqual(planSave(ULTRA, null, { render_quality: 'medium' }, 'mac'),
    { write: { render_quality: 'medium', render_ssaa: false, render_shadow: '512' }, effects: [{ kind: 'restartAvatar' }], restart: 'avatar' });
  assert.deepEqual(planSave(ULTRA, null, { render_quality: 'low', render_sharpen: 0.4 }, 'windows').write,
    { render_quality: 'low', render_ssaa: false, render_shadow: '256' });
  assert.deepEqual(planSave({ ...ULTRA, render_sharpen: 0.4 }, null, { render_quality: 'high' }, 'mac').write,
    { render_quality: 'high', render_shadow: '512', render_sharpen: 0 });
});

test('one of the three rows changed alone makes 画质总档 自定义; 自定义 picked changes no row', () => {
  for (const change of [{ render_ssaa: false }, { render_shadow: '512' }, { render_sharpen: 0.25 }] as Record<string, SettingValue>[]) {
    assert.deepEqual(planSave(ULTRA, null, change, 'mac').write, { ...change, render_quality: 'custom' }, JSON.stringify(change));
  }
  assert.deepEqual(planSave(ULTRA, null, { render_shadow: '1024' }, 'mac').write, {});
  assert.deepEqual(planSave(ULTRA, null, { render_quality: 'custom' }, 'mac'), { write: { render_quality: 'custom' }, effects: [], restart: 'none' });
});

test('without a stored 画质总档 it reads as the tier its rows match, else 自定义', () => {
  assert.equal(current({}, null).values.render_quality, 'ultra');
  assert.equal(current({ render_ssaa: false, render_shadow: '512' }, null).values.render_quality, 'medium');
  assert.equal(current({ render_sharpen: 0.5 }, null).values.render_quality, 'custom');
  assert.equal(current({ render_quality: 'low' }, null).values.render_quality, 'low');
});

test('the machine\'s tier: Apple M1 高, later Apple chips 极高; Windows 极高 with a discrete GPU, else 高: every default keeps 2× SSAA', () => {
  const mac = (cpu: string) => machineQuality('mac', { cpu, gpus: [] });
  assert.deepEqual(['Apple M1', 'Apple M1 Pro', 'Apple M2', 'Apple M3 Max', 'Apple M4'].map(mac), ['high', 'high', 'ultra', 'ultra', 'ultra']);
  const win = (...gpus: [number, number][]) => machineQuality('windows', { cpu: '', gpus: gpus.map(([vendorId, deviceId]) => ({ vendorId, deviceId })) });
  // NVIDIA RTX 3080; AMD RX 7800 XT; Intel Arc A770 and B580; Intel UHD 770 with an NVIDIA laptop GPU.
  assert.deepEqual([win([0x10de, 0x2206]), win([0x1002, 0x747e]), win([0x8086, 0x56a0]), win([0x8086, 0xe20b]), win([0x8086, 0x4680], [0x10de, 0x28e0])],
    ['ultra', 'ultra', 'ultra', 'ultra', 'ultra']);
  // Intel UHD 770 and Meteor Lake Arc graphics; AMD Radeon 780M; none known.
  assert.deepEqual([win([0x8086, 0x4680]), win([0x8086, 0x7d55]), win([0x1002, 0x15bf]), win()], ['high', 'high', 'high', 'high']);
});

test('the first launch writes the machine\'s tier and its rows only when none of them is stored', () => {
  assert.deepEqual(firstQuality({}, 'medium'), { render_quality: 'medium', render_ssaa: false, render_shadow: '512', render_sharpen: 0 });
  assert.deepEqual(firstQuality({ render_shadow: '256' }, 'medium'), {});
  assert.deepEqual(firstQuality({ render_quality: 'custom' }, 'ultra'), {});
});

test('gpuDevices reads app.getGPUInfo\'s devices, the ids unsigned', () => {
  assert.deepEqual(gpuDevices({ gpuDevice: [{ vendorId: 4318, deviceId: 8710 }, { vendorId: -4098, deviceId: 'x' }, null, { vendorId: -1, deviceId: -2 }] }),
    [{ vendorId: 0x10de, deviceId: 0x2206 }, { vendorId: 0xffffffff, deviceId: 0xfffffffe }]);
  assert.deepEqual(gpuDevices(null), []);
});
