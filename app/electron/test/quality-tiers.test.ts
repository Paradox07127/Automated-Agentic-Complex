// 画质总档 (settings.ts): a tier writes 画面增强, 自阴影精度, 地面阴影 and 锐化; one of those changed alone makes it 自定义; a first launch
// starts at the machine's tier.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  current, firstQuality, gpuDevices, machineQuality, planSave, schema, type SettingValue,
} from '../src/common/settings.ts';

const HIGH = { render_quality: 'high', render_aa: 'taa', render_shadow: '1024', render_sharpen: 0 };

test('a tier writes its four rows and restarts her', () => {
  assert.deepEqual(planSave(HIGH, null, { render_quality: 'medium' }, 'mac'),
    { write: { render_quality: 'medium', render_shadow: '512', render_ground_shadow: 'contact' }, effects: [{ kind: 'restartAvatar' }], restart: 'avatar' });
  assert.deepEqual(planSave(HIGH, null, { render_quality: 'ultra' }, 'mac').write, { render_quality: 'ultra', render_aa: 'ssaa', render_shadow: '2048' });
  assert.deepEqual(planSave(HIGH, null, { render_quality: 'low', render_sharpen: 0.4 }, 'windows').write,
    { render_quality: 'low', render_aa: 'off', render_shadow: '512', render_ground_shadow: 'off' });
  assert.deepEqual(planSave({ ...HIGH, render_quality: 'custom', render_shadow: '512', render_sharpen: 0.4 }, null, { render_quality: 'high' }, 'mac').write,
    { render_quality: 'high', render_shadow: '1024', render_sharpen: 0 });
});

test('one of the four rows changed alone makes 画质总档 自定义; 自定义 picked changes no row', () => {
  for (const change of [{ render_aa: 'ssaa' }, { render_shadow: '2048' }, { render_sharpen: 0.25 }, { render_ground_shadow: 'contact' }] as Record<string, SettingValue>[]) {
    assert.deepEqual(planSave(HIGH, null, change, 'mac').write, { ...change, render_quality: 'custom' }, JSON.stringify(change));
  }
  assert.deepEqual(planSave(HIGH, null, { render_shadow: '1024' }, 'mac').write, {});
  assert.deepEqual(planSave(HIGH, null, { render_quality: 'custom' }, 'mac'), { write: { render_quality: 'custom' }, effects: [], restart: 'none' });
});

test('undoing a tier over 自定义 takes 自定义 and its four rows back when the rows are sent with it', () => {
  const mine = { render_quality: 'custom', render_aa: 'ssaa', render_shadow: '2048', render_ground_shadow: 'contact', render_sharpen: 0.4 };
  const picked = { ...mine, ...planSave(mine, null, { render_quality: 'low' }, 'mac').write };
  assert.deepEqual(planSave(picked, null, mine, 'mac').write, { render_quality: 'custom', render_aa: 'ssaa', render_shadow: '2048', render_ground_shadow: 'contact', render_sharpen: 0.4 });
});

test('without a stored 画质总档 it reads as the tier its rows match, else 自定义', () => {
  assert.equal(current({}, null).values.render_quality, 'high');
  assert.equal(current({ render_shadow: '512' }, null).values.render_quality, 'custom');
  assert.equal(current({ render_sharpen: 0.5 }, null).values.render_quality, 'custom');
  assert.equal(current({ render_quality: 'low', render_aa: 'off', render_shadow: '512', render_ground_shadow: 'off' }, null).values.render_quality, 'low');
  // A config from before 高 and 中 drew with TAA.
  assert.equal(current({ render_aa: 'ssaa' }, null).values.render_quality, 'custom');
});

test('a stored tier its rows no longer match reads as the tier they do match; 自定义 stays', () => {
  assert.equal(current({ render_quality: 'ultra', render_aa: 'taa', render_shadow: '1024', render_sharpen: 0 }, null).values.render_quality, 'high');
  assert.equal(current({ render_quality: 'high', render_aa: 'taa', render_shadow: '512', render_ground_shadow: 'contact' }, null).values.render_quality, 'medium');
  assert.equal(current({ render_quality: 'custom', render_aa: 'ssaa', render_shadow: '1024' }, null).values.render_quality, 'custom');
});

test('the machine\'s tier: Apple M1 中, later Apple chips 高; Windows 高 with a discrete GPU, else 中', () => {
  const mac = (cpu: string) => machineQuality('mac', { cpu, gpus: [] });
  assert.deepEqual(['Apple M1', 'Apple M1 Pro', 'Apple M2', 'Apple M3 Max', 'Apple M4'].map(mac), ['medium', 'medium', 'high', 'high', 'high']);
  const win = (...gpus: [number, number][]) => machineQuality('windows', { cpu: '', gpus: gpus.map(([vendorId, deviceId]) => ({ vendorId, deviceId })) });
  // NVIDIA RTX 3080; AMD RX 7800 XT; Intel Arc A770 and B580; Intel UHD 770 with an NVIDIA laptop GPU.
  assert.deepEqual([win([0x10de, 0x2206]), win([0x1002, 0x747e]), win([0x8086, 0x56a0]), win([0x8086, 0xe20b]), win([0x8086, 0x4680], [0x10de, 0x28e0])],
    ['high', 'high', 'high', 'high', 'high']);
  // Intel UHD 770 and Meteor Lake Arc graphics; AMD Radeon 780M; none known.
  assert.deepEqual([win([0x8086, 0x4680]), win([0x8086, 0x7d55]), win([0x1002, 0x15bf]), win()], ['medium', 'medium', 'medium', 'medium']);
});

test('the first launch writes the machine\'s tier and its rows only when none of them is stored', () => {
  assert.deepEqual(firstQuality({}, 'medium'), { render_quality: 'medium', render_aa: 'taa', render_shadow: '512', render_ground_shadow: 'contact', render_sharpen: 0 });
  assert.deepEqual(firstQuality({ render_ground_shadow: 'off' }, 'high'), {});
  assert.deepEqual(firstQuality({ render_shadow: '2048' }, 'medium'), {});
  assert.deepEqual(firstQuality({ render_quality: 'custom' }, 'ultra'), {});
});

test('纹理过滤 is 4× unless saved, lies outside 画质总档 and restarts her', () => {
  assert.deepEqual(schema().find((r) => r.id === 'rnd.texture'), {
    id: 'rnd.texture', group: '@character', label: '纹理过滤', default: '4', kind: 'select',
    options: [{ value: '1', label: '原作' }, { value: '2', label: '2×' }, { value: '4', label: '4×' }, { value: '8', label: '8×' },
      { value: '16', label: '16×' }], restart: 'avatar' });
  assert.equal(current({ render_texture_filter: '8' }, null).values.render_texture_filter, '8');
  assert.deepEqual(planSave(HIGH, null, { render_texture_filter: '16' }, 'mac'),
    { write: { render_texture_filter: '16' }, effects: [{ kind: 'restartAvatar' }], restart: 'avatar' });
  assert.equal(planSave(HIGH, null, { render_quality: 'low' }, 'mac').write.render_texture_filter, undefined);
});

test('gpuDevices reads app.getGPUInfo\'s devices, the ids unsigned', () => {
  assert.deepEqual(gpuDevices({ gpuDevice: [{ vendorId: 4318, deviceId: 8710 }, { vendorId: -4098, deviceId: 'x' }, null, { vendorId: -1, deviceId: -2 }] }),
    [{ vendorId: 0x10de, deviceId: 0x2206 }, { vendorId: 0xffffffff, deviceId: 0xfffffffe }]);
  assert.deepEqual(gpuDevices(null), []);
});

test('existing projection choices survive startup and a matching preset can be applied live', () => {
  const old = { render_quality: 'medium', render_shadow: '512', render_aa: 'taa' };
  assert.equal(current(old, null).values.render_quality, 'custom');
  assert.equal(current(old, null).values.render_ground_shadow, 'cast');
  for (const platform of ['mac', 'windows'] as const) {
    const plan = planSave(old, null, { render_quality: 'medium' }, platform);
    assert.deepEqual(plan.effects, [{ kind: 'renderLive', keys: ['render_ground_shadow'] }]);
    assert.equal(current({ ...old, ...plan.write }, null).values.render_quality, 'medium');
  }
});
