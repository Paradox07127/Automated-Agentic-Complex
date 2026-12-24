// The parts a packaged launch starts: the app's own at their fixed places, and the copies agentd's component store holds (C11 `component.json` and `payload/`).
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ConfigPaths } from '../common/config.ts';
import { finite, isObject, parseJson } from '../common/json.ts';
import { compareVersions } from '../../../../protocol/ui-bridge/components.mts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';

/** The ids agentd's store may hold, in place of the app's own copy or without one. */
const STORE_IDS = ['harness.pi', 'voice.breeze', 'voice.gsv', 'props.cardtable'] as const;

/** The oldest copies this app's agentd runs with: from 0.1.6 on gsv_server cuts the reply of a line it failed to speak. */
const OLDEST: Partial<Record<typeof STORE_IDS[number], string>> = { 'voice.gsv': '0.1.6' };

/** The renderer in `Contents`, on Windows the portable directory, and Python in its component's payload, as tools/release lays them out. */
const PLACES = {
  mac: { renderer: 'MacOS/AgenticComplexMetalAvatar', python: 'bin/agentic-complex-python' },
  windows: { renderer: 'bin/efw.exe', python: 'python.exe' },
} as const;

export interface ComponentInUse { id: string; version: string; bytes: number; source: 'bundle' | 'store' }
interface Component { version: string; bytes: number; payload: string; entrypoints: Record<string, string> }

function readObject(path: string): Record<string, unknown> | null {
  try {
    return asObject(parseJson(readFileSync(path, 'utf8')));
  } catch {
    return null;
  }
}

/** The component `id` for `platform` at `dir`; null when there is none, its manifest is another's or an entrypoint is gone. */
function component(dir: string, id: string, platform: ShellPlatform): Component | null {
  const doc = readObject(join(dir, 'component.json')), payload = join(dir, 'payload');
  if (doc === null || doc.id !== id || doc.platform !== (platform === 'windows' ? 'windows-x64' : 'macos-arm64')
    || typeof doc.version !== 'string' || !finite(doc.bytes) || !isObject(doc.entrypoints)) return null;
  const entrypoints = Object.fromEntries(Object.entries(doc.entrypoints).map(([name, path]) => [name, join(payload, String(path))]));
  return Object.values(entrypoints).every((path) => existsSync(path)) ? { version: doc.version, bytes: doc.bytes, payload, entrypoints } : null;
}

export interface Composition {
  paths: ConfigPaths;
  /** `props.cardtable`'s props package file. */
  cardTable: string | null;
  /** The components a store copy can replace, as they are used: what `components.list` answers. */
  inUse: ComponentInUse[];
}

/** A packaged launch's parts. A copy that `<store>/installed.json` names, at `<store>/<id>/<version>/`, is used when the app carries
 *  none as new; `log` gets a line for each one that is not. */
export function compose({ resources, platform, store, log }: { resources: string; platform: ShellPlatform; store: string; log: (line: string) => void }): Composition {
  const bundled = (id: string) => join(resources, 'components', id), agentd = join(bundled('agentd'), 'payload');
  const installed = readObject(join(store, 'installed.json')) ?? {}, used: Partial<Record<typeof STORE_IDS[number], Component>> = {};
  const inUse: ComponentInUse[] = [];
  for (const id of STORE_IDS) {
    const own = component(bundled(id), id, platform), version = installed[id];
    let copy: Component | null = null;
    if (typeof version === 'string') {
      const newer = own === null || compareVersions(version, own.version) > 0, oldest = OLDEST[id] ?? version;
      const fits = compareVersions(version, oldest) >= 0;
      if (newer && fits) copy = component(join(store, id, version), id, platform);
      if (copy?.version !== version) copy = null;
      if (copy === null) log(`component ${id} ${version} in ${store} not used: ${!fits ? `this app needs ${oldest}` : newer ? 'its manifest or an entrypoint does not hold' : `the app carries ${own.version}`}`);
    }
    const c = copy ?? own;
    if (c === null) continue;
    used[id] = c;
    inUse.push({ id, version: c.version, bytes: c.bytes, source: copy ? 'store' : 'bundle' });
  }
  const gsv = used['voice.gsv']?.entrypoints, pi = used['harness.pi'];
  return {
    paths: {
      avatarExecutable: join(dirname(resources), PLACES[platform].renderer), agentdDir: join(agentd, 'agentd'), agentdLauncher: join(agentd, 'agentd_launcher.py'),
      python: join(bundled('runtime.python'), 'payload', PLACES[platform].python), harnessSites: pi ? { 'harness.pi': pi.payload } : {},
      gsvServer: gsv?.server ?? '', gsvSidecarScript: gsv?.sidecar ?? '', breezeServer: used['voice.breeze']?.entrypoints.server ?? '',
    },
    cardTable: used['props.cardtable']?.entrypoints.package ?? null, inUse,
  };
}
