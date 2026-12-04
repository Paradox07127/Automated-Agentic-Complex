// The C11 files on disk: finding each component's payload and entrypoints, and the config.json fields a packaged launch writes.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import {
  ComponentFailure, type ComponentPlatform, componentPlatform, dropUnmet, type LockEntry, type Manifest, parseLock, parseManifest, type Reason,
} from '../common/components.ts';
import { ConfigError, type ShellPlatform } from '../common/config.ts';

export interface Component { id: string; version: string; payload: string; entrypoints: Record<string, string>; requires: Record<string, string> }

/** The real path, or null when it does not resolve. */
function real(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** `file` exists and, links resolved, stays under `root` (a real path). */
function inside(file: string, root: string): boolean {
  const path = real(file);
  return path !== null && path.startsWith(root + sep);
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * `bundle` (`Contents/Resources/components`) holds `<id>/` with `component.json` and `payload/`. `host` and `renderer`
 * have only `component.json`: their files sit in `Contents` (on Windows the portable directory) where `placed` says, and
 * their `payload` is `Contents`. Throws when the lock or `host` is unusable; any other component that
 * does not resolve, or requires one that does not, is left out of `components` and listed in `failures`.
 */
export function resolveComponents(lockPath: string, bundle: string, platform: ComponentPlatform):
  { components: Component[]; failures: ComponentFailure[] } {
  const text = readText(lockPath);
  if (text === null) throw new ComponentFailure(null, 'lockInvalid');
  const lock = parseLock(text, platform);
  const contents = dirname(dirname(bundle));
  const load = (entry: LockEntry): { manifest: Manifest; component: Component } => {
    const fixed = entry.id === 'host' || entry.id === 'renderer';
    const dir = join(bundle, entry.id);
    const payload = fixed ? contents : join(dir, 'payload');
    const manifest = manifestAt(join(dir, 'component.json'), entry.id, platform);
    const fail = (reason: Reason) => new ComponentFailure(entry.id, reason, manifest.provides);
    if (!(fixed || (existsSync(payload) && statSync(payload).isDirectory()))) throw fail('componentMissing');
    if (manifest.id !== entry.id || manifest.version !== entry.version || manifest.sha256 !== entry.sha256
      || manifest.platform !== lock.platform) throw fail('manifestMismatch');
    const root = real(payload);
    if (root === null) throw fail('componentMissing');
    for (const target of Object.values(manifest.placed)) {
      if (!inside(join(contents, target), root)) throw fail('componentMissing');
    }
    const entrypoints: Record<string, string> = {};
    for (const [name, path] of Object.entries(manifest.entrypoints)) {
      let file = join(payload, path);
      if (fixed) {
        const place = Object.entries(manifest.placed).find(([source]) => path === source || path.startsWith(source + '/'));
        if (place === undefined) throw fail('entrypointMissing');
        file = join(contents, place[1] + path.slice(place[0].length));
      }
      if (!inside(file, root)) throw fail('entrypointMissing');
      entrypoints[name] = file;
    }
    return { manifest, component: { id: entry.id, version: entry.version, payload, entrypoints, requires: manifest.requires } };
  };
  const loaded: { manifest: Manifest; component: Component }[] = [], failures: ComponentFailure[] = [];
  for (const entry of [lock.host, ...lock.components]) {
    try {
      loaded.push(load(entry));
    } catch (e) {
      if (!(e instanceof ComponentFailure) || entry.id === lock.host.id) throw e;
      failures.push(e);
    }
  }
  const met = dropUnmet(lock, loaded.map((l) => l.manifest), failures);
  const kept = new Set(met.kept.map((m) => m.id));
  return { components: loaded.filter((l) => kept.has(l.manifest.id)).map((l) => l.component), failures: met.failures };
}

function manifestAt(path: string, id: string, platform: ComponentPlatform): Manifest {
  const data = readText(path);
  if (data === null) throw new ComponentFailure(id, 'componentMissing');
  const manifest = parseManifest(data, platform);
  if (manifest === null) throw new ComponentFailure(id, 'manifestInvalid');
  if (manifest.id !== id) throw new ComponentFailure(id, 'manifestMismatch');
  return manifest;
}

/** What the lock resolved to; a path is null when its component is in `missing`. */
export interface Composition {
  agentd: string | null; python: string | null; renderer: string | null; webUI: string | null; launcher: string | null;
  /** `harness.pi` → its payload directory. */
  harnessSites: Record<string, string>;
  /** `voice.gsv`'s gsv.cpp server and text sidecar script; null without that optional component. */
  gsvServer: string | null; gsvSidecar: string | null;
  /** Components other than host that did not resolve → why. */
  missing: Record<string, Reason>;
  /** The payloads of the `characters.` components, in lock order: what the seed library is composed of. */
  characters: string[];
  /** The host manifest's `requires`. */
  hostRequires: Record<string, string>;
}

/** A packaged launch's components. Throws ConfigError when the lock or the host is unusable; nothing starts then. */
export function prepareComponents(options: { resources: string; platform: ShellPlatform }): Composition {
  const { resources } = options, platform = componentPlatform(options.platform);
  let resolved: { components: Component[]; failures: ComponentFailure[] };
  try {
    resolved = resolveComponents(join(resources, 'composition.lock.json'), join(resources, 'components'), platform);
  } catch (e) {
    if (!(e instanceof ComponentFailure)) throw e;
    throw new ConfigError(`组件无法使用：${e.component ?? 'composition.lock.json'} ${e.reason}`);
  }
  const missing: Record<string, Reason> = {};
  for (const f of resolved.failures) if (f.component !== null) missing[f.component] = f.reason;
  const url = (id: string, pick: (c: Component) => string | undefined): string | null => {
    if (Object.hasOwn(missing, id)) return null;
    const component = resolved.components.find((c) => c.id === id);
    if (component === undefined) {
      missing[id] = 'componentMissing';
      return null;
    }
    const value = pick(component);
    if (value === undefined) {
      missing[id] = 'entrypointMissing';
      return null;
    }
    return value;
  };
  const agentd = url('agentd', (c) => (existsSync(join(c.payload, 'agentd')) ? join(c.payload, 'agentd') : undefined));
  const launcher = url('agentd', (c) => c.entrypoints.launcher), python = url('runtime.python', (c) => c.entrypoints.python);
  const renderer = url('renderer', (c) => c.entrypoints.executable), webUI = url('web-ui', (c) => c.payload);
  // Optional: a lock without voice.gsv leaves it out of `missing`.
  const voiced = Object.hasOwn(missing, 'voice.gsv') || resolved.components.some((c) => c.id === 'voice.gsv');
  const gsvServer = voiced ? url('voice.gsv', (c) => c.entrypoints.server) : null;
  const gsvSidecar = voiced ? url('voice.gsv', (c) => c.entrypoints.sidecar) : null;
  return {
    agentd: Object.hasOwn(missing, 'agentd') ? null : agentd, python, renderer, webUI, launcher,
    // agentd exits 2 on any other --harness-site ID (C9).
    harnessSites: Object.fromEntries(resolved.components.filter((c) => c.id === 'harness.pi').map((c) => [c.id, c.payload])),
    gsvServer: Object.hasOwn(missing, 'voice.gsv') ? null : gsvServer, gsvSidecar,
    missing, characters: resolved.components.filter((c) => c.id.startsWith('characters.')).map((c) => c.payload),
    // The host always resolves: prepare throws otherwise.
    hostRequires: resolved.components.find((c) => c.id === 'host')!.requires,
  };
}

/** Sets the composition's paths and `missing_components` on a config.json object, keeping its other keys. */
export function setComposition(c: Record<string, unknown>, composition: Composition): void {
  // A missing component's paths are empty: `missing_components` keeps its child from starting.
  c.avatar_executable = composition.renderer ?? '';
  c.agentd_dir = composition.agentd ?? '';
  c.python = composition.python ?? '';
  c.agentd_launcher = composition.launcher ?? '';
  c.harness_sites = composition.harnessSites;
  if (composition.gsvServer !== null && composition.gsvSidecar !== null) {
    c.gsv_server = composition.gsvServer;
    c.gsv_sidecar_script = composition.gsvSidecar;
  } else {
    delete c.gsv_server;
    delete c.gsv_sidecar_script;
  }
  if (Object.keys(composition.missing).length > 0) c.missing_components = composition.missing;
  else delete c.missing_components;
}
