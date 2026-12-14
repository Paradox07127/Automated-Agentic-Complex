// Project-backed scenes have an opt-in renderer. Ordinary avatars and native stages never probe
// its executable, read a project or create its runtime directories.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ShellPlatform } from '../../common/config.ts';
import { studioEngine } from '../platform/index.ts';

export const studioPrefix = 'studio:';

type StudioScene = { value: string; label: string; file: string };
// Node's source tests run from src/main/renderer. In a bundled app the controller is next to main.mjs.
const bridge = fileURLToPath(new URL(import.meta.url.endsWith('.ts')
  ? '../../../../../private/renderer/core/scene/scene_bridge.py' : './scene_bridge.py', import.meta.url));

/** Projects supply data only. The renderer and the Python controller are application-owned. */
export function studioScenes(support: string | null, character: string | null | undefined, selected = ''): StudioScene[] {
  if (!support || !character || (selected && !selected.startsWith(studioPrefix))) return [];
  const dir = join(support, 'scene-projects');
  let names: string[];
  try { names = selected ? [selected.slice(studioPrefix.length)] : readdirSync(dir).sort(); }
  catch { return []; }
  return names.flatMap((name) => {
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(name)) return [];
    try {
      const file = join(dir, name, 'scene.json');
      const scene = JSON.parse(readFileSync(file, 'utf8'));
      if (scene.character !== character || typeof scene.label !== 'string' || !scene.label.trim()
        || !statSync(join(dir, name, 'scene.blend')).isFile()) return [];
      return [{ value: studioPrefix + name, label: scene.label.trim(), file }];
    } catch { return []; }
  });
}

export function studioAvailable(platform: ShellPlatform): boolean {
  return existsSync(bridge) && studioEngine(platform) !== null;
}

export function activeStudio(settings: Record<string, unknown>): string | null {
  const plugins = settings.plugins as Record<string, unknown> | undefined;
  return plugins?.scene_studio === true && settings.viewport !== 'window' && settings.scene_mode === 'box'
    && typeof settings.scene_id === 'string' && settings.scene_id.startsWith(studioPrefix) ? settings.scene_id : null;
}

export function studioLaunch(support: string, scene: StudioScene, platform: ShellPlatform, socket: string, startup: string, character: string) {
  const engine = studioEngine(platform);
  if (!engine || !existsSync(bridge)) throw new Error('Scene engine unavailable');
  const run = mkdtempSync(join(support, 'run', 'studio-'));
  const dispose = () => rmSync(run, { recursive: true, force: true, maxRetries: 2 });
  try {
    const prefs = join(run, 'prefs'), scripts = join(run, 'scripts');
    mkdirSync(prefs); mkdirSync(scripts);
    // Never execute an embedded project script or accept an executable from a scene descriptor.
    const args = ['--factory-startup', '--disable-autoexec', '--offline-mode', '--no-window-focus', '-noaudio',
      '--python-exit-code', '78', '--python', bridge, '--', scene.file, character, socket, startup];
    const env = { BLENDER_USER_CONFIG: prefs, BLENDER_USER_SCRIPTS: scripts, TMPDIR: run, TEMP: run, TMP: run };
    return { executable: engine, args, env, dispose };
  } catch (e) { dispose(); throw e; }
}
