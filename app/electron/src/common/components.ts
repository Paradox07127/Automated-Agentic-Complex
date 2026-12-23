// C11 composition locks and component manifests, and what a missing component does to the renderer (docs/components.md §4).
import { type Backoff, type ChildState, crashState, failedState } from './agentd.ts';
import type { Failure } from './c3.ts';
import type { Config } from './config.ts';
import { i18n } from './i18n.ts';
import { finite, isObject, parseJson } from './json.ts';
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';

/** The values `missing_components` takes, and `lockInvalid` for a lock that cannot be used at all. */
export type Reason = 'lockInvalid' | 'componentMissing' | 'manifestInvalid' | 'manifestMismatch' | 'entrypointMissing'
  | 'requirementUnmet';

export class ComponentFailure extends Error {
  /** null when the lock as a whole is unreadable or malformed. */
  readonly component: string | null;
  readonly reason: Reason;
  /** The interfaces the component's manifest provides; undefined when no manifest of it was read. */
  readonly provides: Record<string, string> | undefined;

  constructor(component: string | null, reason: Reason, provides?: Record<string, string>) {
    super(`${component ?? 'composition.lock.json'} ${reason}`);
    this.component = component;
    this.reason = reason;
    this.provides = provides;
  }
}

export interface LockEntry { id: string; version: string }
export interface Lock { host: LockEntry; components: LockEntry[] }
export interface Manifest {
  id: string; version: string; bytes: number;
  entrypoints: Record<string, string>; provides: Record<string, string>; requires: Record<string, string>;
  /** Of host and renderer: where each file sits instead of in a payload. */
  placed: Record<string, string>;
}

/** C11 `platform`: a lock or manifest for another one than the running OS's does not load. */
export type ComponentPlatform = 'macos-arm64' | 'windows-x64';

export function componentPlatform(os: ShellPlatform): ComponentPlatform {
  return os === 'windows' ? 'windows-x64' : 'macos-arm64';
}

/** An interface's name starts with a capital, a component's id with a small letter. */
const isInterface = (name: string) => /^[A-Z]/.test(name);

const isEntry = (v: unknown): v is LockEntry => isObject(v) && typeof v.id === 'string' && typeof v.version === 'string';
const isStringMap = (v: unknown): v is Record<string, string> => isObject(v) && Object.values(v).every((x) => typeof x === 'string');

/** The app's `composition.lock.json` for `platform`; throws `lockInvalid`. */
export function parseLock(text: string, platform: ComponentPlatform): Lock {
  const doc = parseJson(text);
  if (!isObject(doc) || doc.platform !== platform || !isEntry(doc.host) || !Array.isArray(doc.components) || !doc.components.every(isEntry)) {
    throw new ComponentFailure(null, 'lockInvalid');
  }
  return { host: doc.host, components: doc.components };
}

/** A `component.json` for `platform`; null when a field is not well-formed. */
export function parseManifest(text: string, platform: ComponentPlatform): Manifest | null {
  const doc = parseJson(text);
  if (!isObject(doc) || !isEntry(doc) || doc.platform !== platform || !finite(doc.bytes)) return null;
  const { id, version, bytes, entrypoints, provides, requires, placed = {} } = doc;
  if (!isStringMap(entrypoints) || !isStringMap(provides) || !isStringMap(requires) || !isStringMap(placed)) return null;
  return { id, version, bytes, entrypoints, provides, requires, placed };
}

/**
 * Over the manifests that loaded, drops each one whose component or interface requirements the rest do not meet, as
 * `requirementUnmet`, until none drops. The host runs without an interface when a failed component provides it, or
 * might (no manifest of it was read); throws when the host itself is unmet.
 */
export function dropUnmet(lock: Lock, loaded: Manifest[], failures: ComponentFailure[]): { kept: Manifest[]; failures: ComponentFailure[] } {
  let kept = loaded;
  const failed = [...failures];
  for (;;) {
    const versions = new Map(kept.map((m) => [m.id, m.version]));
    const provided = new Set(kept.flatMap((m) => Object.entries(m.provides).map(([k, v]) => `${k}\0${v}`)));
    const interfaces = new Set(kept.flatMap((m) => Object.keys(m.provides)));
    const met = (m: Manifest, name: string, version: string) => {
      if (isInterface(name) ? provided.has(`${name}\0${version}`) : versions.get(name) === version) return true;
      if (m.id !== lock.host.id) return false;
      if (isInterface(name)) return !interfaces.has(name) && failed.some((f) => f.provides === undefined || Object.hasOwn(f.provides, name));
      return lock.components.some((c) => c.id === name && c.version === version) && failed.some((f) => f.component === name);
    };
    const unmet = new Set(kept.filter((m) => !Object.entries(m.requires).every(([k, v]) => met(m, k, v))).map((m) => m.id));
    if (unmet.size === 0) return { kept, failures: failed };
    if (unmet.has(lock.host.id)) throw new ComponentFailure(lock.host.id, 'requirementUnmet');
    for (const m of kept) if (unmet.has(m.id)) failed.push(new ComponentFailure(m.id, 'requirementUnmet', m.provides));
    kept = kept.filter((m) => !unmet.has(m.id));
  }
}

/** Why the renderer does not start with this config; null when it may. */
export function rendererPreflight(config: Config): ChildState | null {
  if (Object.hasOwn(config.missingComponents, 'renderer')) return { kind: 'failed', reason: i18n.t('appCommon:child.missingComponent', { id: 'renderer' }) };
  if (config.characterLibraryMissing.length > 0) {
    return { kind: 'failed', reason: i18n.t('appCommon:child.noLibrary', { ids: config.characterLibraryMissing.join(' ') }) };
  }
  return null;
}

/** The renderer's state after it exits: 78 (the package does not load), 69 (no usable Metal device) and 71 (Vulkan cannot run)
 * fail without a restart. `cause` is the failure it gave; without its code the exit status's generic one stands. */
export function rendererExit(status: number | null, signal: string | null, backoff: Backoff, cause: Partial<Failure> = {}): ChildState {
  const as = (generic: string): Failure => ({ code: cause.code ?? generic, ...(cause.detail !== undefined && { detail: cause.detail }) });
  if (signal === null && status === 78) return failedState(as('load_failed'), 'load_failed');
  if (signal === null && (status === 69 || status === 71)) return failedState(as('gpu_unavailable'), 'gpu_unavailable');
  return crashState(backoff.recordCrash(), as('host_exit'));
}
