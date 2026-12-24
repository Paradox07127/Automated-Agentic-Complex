// The parts a packaged launch starts: the app's own at their fixed places, and the copies agentd's component store holds (C11 `component.json` and `payload/`).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ConfigPaths } from '../common/config.ts';
import { finite, isObject, parseJson } from '../common/json.ts';
import { compareVersions, fits, OLDEST } from '../../../../protocol/ui-bridge/components.mts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';

/** The ids agentd's store may hold, in place of the app's own copy or without one. */
const STORE_IDS = ['harness.pi', 'voice.breeze', 'voice.gsv', 'props.cardtable'] as const;

/** The renderer in `Contents`, on Windows the portable directory, and Python in its component's payload, as tools/release lays them out. */
const PLACES = {
  mac: { renderer: 'MacOS/AgenticComplexMetalAvatar', python: 'bin/agentic-complex-python' },
  windows: { renderer: 'bin/efw.exe', python: 'python.exe' },
} as const;

export interface ComponentInUse { id: string; version: string; bytes: number; source: 'bundle' | 'store' }
interface Component { version: string; bytes: number; payload: string; entrypoints: Record<string, string>; requires: Record<string, unknown> }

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
  return Object.values(entrypoints).every((path) => existsSync(path)) ? { version: doc.version, bytes: doc.bytes, payload, entrypoints, requires: asObject(doc.requires) ?? {} } : null;
}

/** What the app's components at `dir` meet a store copy's `requires` with: each one's version and what it provides. */
function provided(dir: string): Record<string, unknown> {
  const docs = existsSync(dir) ? readdirSync(dir).map((id) => readObject(join(dir, id, 'component.json'))) : [];
  return Object.assign({}, ...docs.flatMap((doc) => (doc === null ? [] : [{ [String(doc.id)]: doc.version }, asObject(doc.provides) ?? {}])));
}

/** The first of `requires` that `provides` does not meet, as agentd's components/index.py `meets` has it: a required version is the provided one or its first numbers. */
const unmet = (requires: Record<string, unknown>, provides: Record<string, unknown>) =>
  Object.entries(requires).find(([name, version]) => !(name in provides) || !`${String(provides[name])}.`.startsWith(`${String(version)}.`));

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
  const bundled = (id: string) => join(resources, 'components', id), agentd = join(bundled('agentd'), 'payload'), provides = provided(join(resources, 'components'));
  const installed = readObject(join(store, 'installed.json')) ?? {}, used: Partial<Record<typeof STORE_IDS[number], Component>> = {};
  const inUse: ComponentInUse[] = [];
  for (const id of STORE_IDS) {
    const own = component(bundled(id), id, platform), version = installed[id];
    let copy: Component | null = null;
    if (typeof version === 'string') {
      const newer = own === null || compareVersions(version, own.version) > 0;
      let why = !fits(id, version) ? `this app needs ${OLDEST[id]}` : newer ? null : `the app carries ${own.version}`;
      if (why === null) {
        copy = component(join(store, id, version), id, platform);
        const lacks = copy && unmet(copy.requires, provides);
        why = copy?.version !== version ? 'its manifest or an entrypoint does not hold' : lacks ? `it needs ${lacks.join(' ')}, which this app does not have` : null;
      }
      if (why !== null) {
        copy = null;
        log(`component ${id} ${version} in ${store} not used: ${why}`);
      }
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
