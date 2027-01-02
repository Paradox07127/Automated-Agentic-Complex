import assert from 'node:assert/strict';
import { test } from 'node:test';
import { liveRenderPayload, previewLook, renderSettings } from '../src/common/camera-model.ts';
import type { Config } from '../src/common/config.ts';
import { planSave } from '../src/common/settings.ts';
import { rendererArguments } from '../src/main/renderer/supervisor.ts';
import { SETTINGS } from '../../../protocol/settings/settings.generated.mts';
import { takesLook } from './look-shape.ts';

type Look = Record<string, Record<string, unknown>>;

/** What a renderer launched with `settings` is given after `--agentic-complex-<name>`. */
function launched(settings: Record<string, unknown>, platform: 'mac' | 'windows', name: string): string {
  const args = rendererArguments({ config: { agentdStateDir: '/a', characters: [], worn: [] } as unknown as Config, settings, state: {}, character: 'aster', parentPid: 1,
    socketPath: '/s', captureDir: '/p', platform });
  const at = args.indexOf(`--agentic-complex-${name}`);
  assert.ok(at >= 0, name);
  return args[at + 1]!;
}

test('presets reach both the desktop and preview, preserving independent frame and filter choices', () => {
  for (const platform of ['mac', 'windows'] as const) {
    let saved = { render_fps: '120', render_texture_filter: '8' };
    const scales = new Set<unknown>();
    for (const tier of ['light', 'high']) {
      saved = { ...saved, ...planSave(saved, null, { render_quality: tier }, platform).write };
      const desktop = (JSON.parse(launched(saved, platform, 'look')) as Look).build!, preview = (previewLook(renderSettings(saved, platform)) as Look).build!;
      assert.equal(launched(saved, platform, 'render-fps'), '120');
      assert.equal(desktop.texture_anisotropy, 8);
      assert.deepEqual(preview, desktop);
      scales.add(desktop.render_scale);
    }
    assert.equal(scales.size, 2, 'the quality change must reach both renders');
  }
});

test('textures by her size on the screen are the renderers\' own choice', () => {
  const limit = (saved: Record<string, unknown>) => (JSON.parse(launched(saved, 'mac', 'look')) as Look).build!.texture_limit;
  assert.deepEqual([limit({}), limit({ render_texture_limit: '0' }), limit({ render_texture_limit: '512' })], [-1, 0, 512]);
});

test('a start in a model she wears names that package, with its own switches and without the look and layers of her own', () => {
  const start = (look: string) => rendererArguments({ config: { agentdStateDir: '/a', characters: [], worn: [{ id: 'robe', name: 'Robe', by: 'aster' }] } as unknown as Config,
    settings: { mod_settings: { aster: { default: { coat: 1 }, robe: { hat: 1 } } } }, state: { last_appearance: { aster: look, birch: 'robe' }, hidden_layers: { aster: ['weapon'] } },
    character: 'aster', parentPid: 1, socketPath: '/s', captureDir: '/p', platform: 'mac' });
  const of = (args: string[]) => [args[args.indexOf('--agentic-complex-character') + 1], ...['appearance', 'hidden-layers'].map((n) => args.includes(`--agentic-complex-${n}`)),
    JSON.parse(args[args.indexOf('--agentic-complex-mod-settings') + 1]!)];
  assert.deepEqual([of(start('robe')), of(start('summer'))],
    [['robe', false, false, { default: { hat: 1 } }], ['aster', true, true, { default: { coat: 1 } }]]);
});

test('every setting of how she is drawn reaches her at a start with the value a save sends her, and the ones the preview shows reach it', () => {
  const drawn = SETTINGS.filter((s) => s.live === 'renderer' || (s.restart === 'avatar' && s.key !== 'speech_expressions'));
  // The preview takes the dance volume by itself (PreviewSession.setVolume).
  const DESKTOP_ONLY = /camera|^bust_|facing|^step_|weather|^dance_volume|^desktop_depth/;
  for (const platform of ['mac', 'windows'] as const) {
    for (const row of drawn) {
      const view = { framing: row.key.startsWith('bust_') ? 'bust' : 'full' }, shown = previewLook(renderSettings(view, platform));
      const before = JSON.parse(launched(view, platform, 'look')) as Look;
      const values = row.kind === 'toggle' ? [!row.default] : row.kind === 'slider' ? [row.min, row.max] : row.kind === 'choice' || row.kind === 'dropdown' ? row.options : [];
      for (const value of values.filter((v) => v !== row.default)) {
        const settings = { ...view, [row.key]: value }, at = `${platform} ${row.key}=${value}`;
        const sent = JSON.parse(launched(settings, platform, 'look')) as Record<string, unknown>;
        const { v, type, ...look } = sent;
        assert.deepEqual([v, type, takesLook(look)], [1, 'set_render', true], at);
        assert.notDeepEqual(sent, before, at);
        const { build, ...live } = look;
        assert.deepEqual(liveRenderPayload(settings, platform), live, at);
        if (row.live !== 'renderer') assert.notDeepEqual(build, before.build, at);
        assert.equal(JSON.stringify(previewLook(renderSettings(settings, platform))) === JSON.stringify(shown), DESKTOP_ONLY.test(row.key), at);
      }
    }
  }
});

test('the picture effects and sharpening change on the running renderer', () => {
  const rows = SETTINGS.filter((s) => s.page === 'render/effects' || s.key === 'render_sharpen');
  assert.deepEqual(rows.filter((s) => s.restart !== 'none' || s.live !== 'renderer'), []);
  const { effects } = liveRenderPayload({ render_line: false, render_highlight: 0.37, render_self_shadow: false }, 'mac') as Look;
  assert.deepEqual([effects!.outline, effects!.highlight, effects!.self_shadow, effects!.rim], [false, 0.37, false, 1]);
});

test('a start in full body has the bust\'s saved box too, for the change of view that follows', () => {
  const { camera } = JSON.parse(launched({ framing: 'full', bust_size: 1.5, bust_rise: 0.2, bust_edge: 'cut' }, 'mac', 'look')) as Look;
  assert.deepEqual([camera!.framing, camera!.size, camera!.rise, camera!.edge], ['full', 1.5, 0.2, 'cut']);
});
