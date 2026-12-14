import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  current, firstQuality, gpuDevices, machineQuality, planSave, schema, type SettingValue,
} from '../src/common/settings.ts';

const HIGH = { render_quality: 'high', render_aa: 'taa', render_shadow: '1024', render_sharpen: 0 };

test('each preset round-trips on both hosts and restores earlier manual choices in one save', () => {
  const mine = { ...firstQuality({}, 'high'), render_quality: 'custom', render_scale: 0.77, render_sharpen: 0.35, render_particles: false };
  for (const platform of ['mac', 'windows'] as const) {
    for (const tier of ['light', 'low', 'medium', 'high', 'ultra'] as const) {
      const plan = planSave(mine, null, { render_quality: tier }, platform);
      assert.deepEqual(plan.effects, [{ kind: 'restartAvatar' }]);
      const picked = { ...mine, ...plan.write };
      assert.equal(current(picked, null).values.render_quality, tier);
      assert.equal(picked.render_sharpen, 0);
      assert.deepEqual({ ...picked, ...planSave(picked, null, mine, platform).write }, mine);
    }
  }
});

test('changing any preset control independently selects Custom without changing unrelated settings', () => {
  const high = firstQuality({}, 'high');
  for (const [key, value] of Object.entries(firstQuality({}, 'light'))) {
    if (key === 'render_quality' || value === high[key]) continue;
    assert.deepEqual(planSave(high, null, { [key]: value }, 'mac').write, { [key]: value, render_quality: 'custom' });
  }
  assert.deepEqual(planSave(HIGH, null, { render_quality: 'custom' }, 'mac'), { write: { render_quality: 'custom' }, effects: [], restart: 'none' });
  assert.equal(current({}, null).values.render_quality, 'high');
  assert.equal(current({ ...high, render_scale: .87 }, null).values.render_quality, 'custom');
  assert.equal(current({ ...high, render_quality: 'custom' }, null).values.render_quality, 'custom');
  assert.equal(current({ ...high, render_quality: 'low' }, null).values.render_quality, 'high');
});

test('the machine\'s tier: base M1 低, M1 Pro 中, later Apple chips 高; Windows 高 with a discrete GPU, else 中', () => {
  const mac = (cpu: string) => machineQuality('mac', { cpu, gpus: [] });
  assert.deepEqual(['Apple M1', 'Apple M1 Pro', 'Apple M2', 'Apple M3 Max', 'Apple M4'].map(mac), ['low', 'medium', 'high', 'high', 'high']);
  const win = (...gpus: [number, number][]) => machineQuality('windows', { cpu: '', gpus: gpus.map(([vendorId, deviceId]) => ({ vendorId, deviceId })) });
  // NVIDIA RTX 3080; AMD RX 7800 XT; Intel Arc A770 and B580; Intel UHD 770 with an NVIDIA laptop GPU.
  assert.deepEqual([win([0x10de, 0x2206]), win([0x1002, 0x747e]), win([0x8086, 0x56a0]), win([0x8086, 0xe20b]), win([0x8086, 0x4680], [0x10de, 0x28e0])],
    ['high', 'high', 'high', 'high', 'high']);
  // Intel UHD 770 and Meteor Lake Arc graphics; AMD Radeon 780M; none known.
  assert.deepEqual([win([0x8086, 0x4680]), win([0x8086, 0x7d55]), win([0x1002, 0x15bf]), win()], ['medium', 'medium', 'medium', 'medium']);
});

test('the first launch writes the machine\'s tier and its rows only when none of them is stored', () => {
  assert.equal(firstQuality({}, 'medium').render_scale, 0.85);
  assert.deepEqual(firstQuality({ render_scale: 0.6 }, 'medium'), {});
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
  const old = { ...firstQuality({}, 'medium'), render_ground_shadow: 'cast' };
  assert.equal(current(old, null).values.render_quality, 'custom');
  assert.equal(current(old, null).values.render_ground_shadow, 'cast');
  for (const platform of ['mac', 'windows'] as const) {
    const plan = planSave(old, null, { render_quality: 'medium' }, platform);
    assert.deepEqual(plan.effects, [{ kind: 'renderLive', keys: ['render_ground_shadow'] }]);
    assert.equal(current({ ...old, ...plan.write }, null).values.render_quality, 'medium');
  }
});
