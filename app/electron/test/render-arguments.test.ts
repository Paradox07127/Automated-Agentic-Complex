// lookArguments and renderArguments (src/main/renderer/supervisor.ts): each render setting's non-default values, clamps and
// rounding, and wrong values left at the default; behaviorSwitches' defaults.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { behaviorSwitches, planSave } from '../src/common/settings.ts';
import { lookArguments, renderArguments } from '../src/main/renderer/supervisor.ts';

const LOOK_BASE = ['--agentic-complex-ssaa', '1', '--agentic-complex-temporal-aa', '1', '--agentic-complex-shadow-resolution', '1024',
  '--agentic-complex-model-detail', '100', '--agentic-complex-texture-limit', '0',
  '--agentic-complex-self-shadow', '1', '--agentic-complex-extra-lights', '1',
  '--agentic-complex-bloom', '1', '--agentic-complex-character-particles', '1', '--agentic-complex-spatial-aa', '1',
  '--agentic-complex-texture-anisotropy', '4', '--agentic-complex-outline', 'original',
  '--agentic-complex-light-yaw', '0', '--agentic-complex-light-pitch', '0', '--agentic-complex-light-strength', '1',
  '--agentic-complex-secondary-motion', '1', '--agentic-complex-imported-physics', '1', '--agentic-complex-cloth-lightness', '0',
  '--agentic-complex-ground-shadow', 'cast', '--agentic-complex-dof', 'off',
  '--agentic-complex-render-scale', '100'];
const RENDER_BASE = [...LOOK_BASE, '--agentic-complex-render-fps', '60',
  '--agentic-complex-sharpen', '0', '--agentic-complex-camera-yaw', '0', '--agentic-complex-camera-pitch', '0',
  '--agentic-complex-facing-mode', 'auto',
  '--agentic-complex-speech-expressions', 'on', '--agentic-complex-camera-zoom', '1', '--agentic-complex-camera-sway', '0',
  '--agentic-complex-camera-track', 'stage', '--agentic-complex-capture-dir', '/p'];

/** Settings, then the flags (without `--agentic-complex-`) whose values differ from LOOK_BASE and from RENDER_BASE; a flag
 *  RENDER_BASE lacks comes after its flags, a null one is left out. */
const CASES: [Record<string, unknown>, Record<string, string>, Record<string, string | null>][] = [
  [{}, {}, {}],
  [{ render_aa: 'off' }, { 'temporal-aa': '0', 'spatial-aa': '0' }, { 'temporal-aa': '0', 'spatial-aa': '0' }],
  [{ render_aa: 'smaa' }, { 'temporal-aa': '0' }, { 'temporal-aa': '0' }],
  [{ render_scale: 0.63 }, { 'render-scale': '63' }, { 'render-scale': '63' }],
  [{ render_aa: 'ssaa' }, { 'ssaa': '2', 'temporal-aa': '0' }, { 'ssaa': '2', 'temporal-aa': '0' }],
  [{ render_extra_lights: false, render_self_shadow: false }, { 'self-shadow': '0', 'extra-lights': '0' }, { 'self-shadow': '0', 'extra-lights': '0' }],
  [{ render_shadow: '512' }, { 'shadow-resolution': '512' }, { 'shadow-resolution': '512' }],
  [{ render_texture_filter: '1' }, { 'texture-anisotropy': '1' }, { 'texture-anisotropy': '1' }],
  [{ render_texture_filter: '8' }, { 'texture-anisotropy': '8' }, { 'texture-anisotropy': '8' }],
  [{ render_texture_filter: '16' }, { 'texture-anisotropy': '16' }, { 'texture-anisotropy': '16' }],
  [{ render_texture_filter: '3' }, {}, {}],
  [{ render_outline: 'subtle' }, { 'outline': 'subtle' }, { 'outline': 'subtle' }],
  [{ render_outline: 'contrast' }, { 'outline': 'contrast' }, { 'outline': 'contrast' }],
  [{ render_light_yaw: -180 }, { 'light-yaw': '-180' }, { 'light-yaw': '-180' }],
  [{ render_light_yaw: 180 }, { 'light-yaw': '180' }, { 'light-yaw': '180' }],
  [{ render_light_pitch: -60 }, { 'light-pitch': '-60' }, { 'light-pitch': '-60' }],
  [{ render_light_pitch: 60 }, { 'light-pitch': '60' }, { 'light-pitch': '60' }],
  [{ render_light_strength: 0.25 }, { 'light-strength': '0.25' }, { 'light-strength': '0.25' }],
  [{ render_light_strength: 2 }, { 'light-strength': '2' }, { 'light-strength': '2' }],
  [{ render_secondary_motion: false }, { 'secondary-motion': '0' }, { 'secondary-motion': '0' }],
  [{ render_imported_physics: false, render_cloth_lightness: 0.35 }, { 'imported-physics': '0', 'cloth-lightness': '0.35' },
    { 'imported-physics': '0', 'cloth-lightness': '0.35' }],
  [{ render_cloth_lightness: 1.5 }, {}, {}],
  [{ render_ground_shadow: 'off' }, { 'ground-shadow': 'off' }, { 'ground-shadow': 'off' }],
  [{ render_ground_shadow: 'contact' }, { 'ground-shadow': 'contact' }, { 'ground-shadow': 'contact' }],
  [{ render_dof: 'closeup' }, { 'dof': 'closeup' }, { 'dof': 'closeup' }],
  [{ render_fps: '45' }, {}, { 'render-fps': '45' }],
  [{ render_fps: '30' }, {}, { 'render-fps': '30' }],
  [{ render_sharpen: 0.5 }, {}, { 'sharpen': '0.5' }],
  [{ render_sharpen: 1.5 }, {}, {}],
  [{ render_camera_yaw: -180 }, {}, { 'camera-yaw': '-180' }],
  [{ render_camera_yaw: -90.5 }, {}, { 'camera-yaw': '-90.5' }],
  [{ render_camera_yaw: 12.3 }, {}, { 'camera-yaw': '12.5' }],
  [{ render_camera_yaw: 12.25 }, {}, { 'camera-yaw': '12.5' }],
  [{ render_camera_yaw: 180.2 }, {}, { 'camera-yaw': '180' }],
  [{ render_camera_yaw: -180.25 }, {}, { 'camera-yaw': '-180' }],
  [{ render_camera_pitch: -20 }, {}, { 'camera-pitch': '-20' }],
  [{ render_camera_pitch: -10.5 }, {}, { 'camera-pitch': '-10.5' }],
  [{ render_camera_pitch: 20.2 }, {}, { 'camera-pitch': '20' }],
  [{ render_camera_pitch: -20.25 }, {}, { 'camera-pitch': '-20' }],
  [{ render_camera_pitch: 3.14 }, {}, { 'camera-pitch': '3' }],
  [{ render_facing_mode: 'front' }, {}, { 'facing-mode': 'front' }],
  [{ render_facing_mode: 'side' }, {}, { 'facing-mode': 'side' }],
  [{ render_facing_mode: 'back' }, {}, { 'facing-mode': 'back' }],
  [{ speech_expressions: false }, {}, { 'speech-expressions': 'off' }],
  [{ render_camera_zoom: 1.05 }, {}, { 'camera-zoom': '1.05' }],
  [{ render_camera_zoom: 4 }, {}, { 'camera-zoom': '4' }],
  [{ render_camera_zoom: 1.03 }, {}, { 'camera-zoom': '1.03' }],
  [{ render_camera_sway: true }, {}, { 'camera-sway': '1' }],
  [{ render_camera_track: 'off' }, {}, { 'camera-track': 'off' }],
  [{ framing: 'bust' }, {}, { 'camera-zoom': null, 'camera-framing': 'bust', 'camera-distance': '1', 'camera-fov': '35' }],
  // 半身 launches on its own camera, its pitch to ±30, yaw and pitch to the nearest 0.5, a distance and a fov in place of the zoom.
  [{ framing: 'bust', render_camera_yaw: 20, render_camera_zoom: 3, bust_camera_yaw: -30.2, bust_camera_pitch: 27.3, bust_camera_distance: 1.5,
    bust_camera_fov: 48, bust_camera_zoom: 2, bust_cut: 1.25 }, {},
  { 'camera-yaw': '-30', 'camera-pitch': '27.5', 'camera-zoom': null, 'camera-framing': 'bust', 'camera-distance': '1.5', 'camera-fov': '48' }],
  [{ framing: 'bust', bust_camera_pitch: 31, bust_camera_distance: 3.5, bust_camera_fov: 19 }, {},
    { 'camera-zoom': null, 'camera-framing': 'bust', 'camera-distance': '1', 'camera-fov': '35' }],
  [{ framing: 'bust', bust_camera_distance: 0.5, bust_camera_fov: 60 }, {},
    { 'camera-zoom': null, 'camera-framing': 'bust', 'camera-distance': '0.5', 'camera-fov': '60' }],
  [{ render_camera_pitch: 25, bust_camera_yaw: 40 }, {}, {}],
  [{ render_aa: 'taa', render_shadow: '2048', render_texture_filter: '2', render_outline: 'subtle', render_light_yaw: -15, render_light_pitch: 10,
    render_light_strength: 0.75, render_secondary_motion: false, render_ground_shadow: 'contact', render_dof: 'closeup',
    render_fps: '30', bust_camera_yaw: -90.5, bust_camera_pitch: 12.3,
    render_facing_mode: 'side', speech_expressions: false, bust_camera_distance: 2.5,
    render_camera_sway: true, render_camera_track: 'off', framing: 'bust', bust_camera_fov: 22 },
  { 'ssaa': '1', 'temporal-aa': '1', 'shadow-resolution': '2048', 'texture-anisotropy': '2', 'outline': 'subtle', 'light-yaw': '-15', 'light-pitch': '10',
    'light-strength': '0.75', 'secondary-motion': '0', 'ground-shadow': 'contact', 'dof': 'closeup' },
  { 'ssaa': '1', 'temporal-aa': '1', 'shadow-resolution': '2048', 'texture-anisotropy': '2', 'outline': 'subtle', 'light-yaw': '-15', 'light-pitch': '10',
    'light-strength': '0.75', 'secondary-motion': '0', 'ground-shadow': 'contact', 'dof': 'closeup', 'render-fps': '30',
    'camera-yaw': '-90.5', 'camera-pitch': '12.5', 'facing-mode': 'side',
    'speech-expressions': 'off', 'camera-zoom': null, 'camera-sway': '1', 'camera-track': 'off', 'camera-framing': 'bust',
    'camera-distance': '2.5', 'camera-fov': '22' }],
  [{ render_aa: 'bogus', render_shadow: 'bogus', render_texture_filter: 'bogus', render_outline: 'bogus', render_light_yaw: 'bogus', render_light_pitch: 'bogus',
    render_light_strength: 'bogus', render_secondary_motion: 'bogus', render_imported_physics: 'bogus', render_cloth_lightness: 'bogus',
    render_ground_shadow: 'bogus', render_dof: 'bogus',
    render_fps: 'bogus', render_camera_yaw: 'bogus', render_camera_pitch: 'bogus',
    render_facing_mode: 'bogus', speech_expressions: 'bogus',
    render_camera_zoom: 'bogus', render_camera_sway: 'bogus', render_camera_track: 'bogus', stay_mode: 'bogus', framing: 'bogus',
    bust_camera_yaw: 'bogus', bust_camera_pitch: 'bogus', bust_camera_distance: 'bogus', bust_camera_fov: 'bogus' }, {}, {}],
  [{ plugins: { light_ai: false }, render_fps: '30', render_camera_yaw: -45.5, unrelated: { a: 1 } }, {},
    { 'render-fps': '30', 'camera-yaw': '-45.5' }],
];

/** `base` with `changed`'s values put in, a flag it lacks appended, a null one taken out. */
function expected(base: string[], changed: Record<string, string | null>): string[] {
  const flags = new Map<string, string>();
  for (let i = 0; i < base.length; i += 2) flags.set(base[i]!, base[i + 1]!);
  for (const [flag, value] of Object.entries(changed)) {
    if (value === null) flags.delete(`--agentic-complex-${flag}`);
    else flags.set(`--agentic-complex-${flag}`, value);
  }
  return [...flags].flat();
}

test('each case gives its look and render arguments', () => {
  for (const [settings, look, render] of CASES) {
    assert.deepEqual(lookArguments(settings), expected(LOOK_BASE, look), JSON.stringify(settings));
    assert.deepEqual(renderArguments(settings, '/p'), expected(RENDER_BASE, render), JSON.stringify(settings));
  }
});

test('behaviorSwitches: sitting on and leaning against windows are on unless stored as false', () => {
  const switches = (raw: Record<string, unknown>) => {
    const b = behaviorSwitches(raw, false);
    return [b.sit_window_top, b.hold_window_edge];
  };
  assert.deepEqual(switches({}), [true, true]);
  assert.deepEqual(switches({ sit_on_windows: false, lean_on_edges: false }), [false, false]);
  assert.deepEqual(switches({ sit_on_windows: 1, lean_on_edges: 'false' }), [true, true]);
  assert.deepEqual(switches({ sit_on_windows: null, lean_on_edges: 0 }), [true, true]);
  assert.deepEqual(behaviorSwitches({ framing: 'bust', stay_mode: 'roam', sit_on_windows: false }, true),
    { stay_in_place: true, sit_window_top: false, hold_window_edge: true, bust_framing: true, hold_free_walks: true });
  assert.equal(behaviorSwitches({ stay_mode: 'stay', framing: 'full' }, false).stay_in_place, true);
});

test('presets reach both the desktop and preview, preserving independent frame and filter choices', () => {
  for (const platform of ['mac', 'windows'] as const) {
    let saved = { render_fps: '120', render_texture_filter: '8', render_sharpen: 0.35 };
    for (const [tier, samples, temporal, shadow, ground] of [
      ['light', '1', '0', '512', 'off'], ['low', '1', '0', '512', 'off'], ['medium', '1', '1', '512', 'contact'],
      ['ultra', '2', '0', '2048', 'cast'], ['high', '1', '1', '1024', 'cast'],
    ] as const) {
      saved = { ...saved, ...planSave(saved, null, { render_quality: tier }, platform).write };
      const desktop = renderArguments(saved, '/p');
      const read = (args: string[], key: string) => args[args.indexOf('--agentic-complex-' + key) + 1];
      for (const args of [desktop, lookArguments(saved)]) {
        assert.deepEqual(['ssaa', 'temporal-aa', 'shadow-resolution', 'ground-shadow', 'texture-anisotropy'].map((k) => read(args, k)),
          [samples, temporal, shadow, ground, '8']);
      }
      if (tier === 'light' || tier === 'high') {
        const light = tier === 'light';
        for (const args of [desktop, lookArguments(saved)]) {
          assert.deepEqual(['model-detail', 'texture-limit', 'bloom', 'character-particles', 'spatial-aa', 'self-shadow', 'extra-lights'].map((k) => read(args, k)),
            light ? ['50', '512', '0', '0', '0', '1', '1'] : ['100', '0', '1', '1', '1', '1', '1']);
        }
        for (const args of [desktop, lookArguments(saved)]) assert.equal(read(args, 'render-scale'), light ? '50' : '100');
      }
      assert.equal(read(desktop, 'render-fps'), '120');
      assert.equal(read(desktop, 'sharpen'), '0');
    }
  }
});
