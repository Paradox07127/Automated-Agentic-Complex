import assert from 'node:assert/strict';
import { test } from 'node:test';
import { liveRenderPayload } from '../src/common/camera-model.ts';
import { planSave } from '../src/common/settings.ts';
import { lookArguments, renderArguments } from '../src/main/renderer/supervisor.ts';

test('presets reach both the desktop and preview, preserving independent frame and filter choices', () => {
  for (const platform of ['mac', 'windows'] as const) {
    let saved = { render_fps: '120', render_texture_filter: '8' };
    const scales = new Set<string>();
    for (const tier of ['light', 'high']) {
      saved = { ...saved, ...planSave(saved, null, { render_quality: tier }, platform).write };
      const desktop = renderArguments(saved, '/p'), preview = lookArguments(saved);
      const read = (args: string[], key: string) => {
        const index = args.indexOf('--agentic-complex-' + key);
        assert.ok(index >= 0, key);
        return args[index + 1]!;
      };
      assert.equal(read(desktop, 'render-fps'), '120');
      for (const args of [desktop, preview]) assert.equal(read(args, 'texture-anisotropy'), '8');
      assert.equal(read(preview, 'render-scale'), read(desktop, 'render-scale'));
      scales.add(read(desktop, 'render-scale'));
    }
    assert.equal(scales.size, 2, 'the quality change must reach both renders');
  }
});

test('the saved weather reaches her at a start and at a save', () => {
  const saved = { render_weather: 'snow' }, args = renderArguments(saved, '/p');
  assert.equal(args[args.indexOf('--agentic-complex-weather') + 1], 'snow');
  assert.ok(planSave({}, null, saved, 'mac').effects.some((e) => e.kind === 'renderLive'));
  assert.equal(liveRenderPayload(saved, 'mac').weather, 'snow');
});
