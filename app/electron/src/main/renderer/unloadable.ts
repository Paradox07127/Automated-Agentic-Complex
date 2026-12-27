// What the renderer or agentd said of a character's package it did not load, as character.list marks her and a start passes
// her over: kept until a launch or switch shows her, or the catalog names another package file for her.
import errors from '../../../../../protocol/errors/errors.json' with { type: 'json' };
import type { Failure } from '../../common/c3.ts';
import type { CharacterEvent } from '../../common/switch.ts';
import { readCatalogDocument } from '../catalog.ts';

/** The failures that are the package's own: it loads at no later try either. */
export const PACKAGE_CODES: ReadonlySet<string> = new Set(errors.errors.filter((e) => 'package' in e).map((e) => e.code));

/** The package file `catalog` names for a character now; null for none or an unreadable catalog. */
export const catalogPackage = (catalog: string) => (id: string): string | null => {
  try {
    return readCatalogDocument(catalog).entries.find((e) => e.id === id)?.package ?? null;
  } catch {
    return null;
  }
};

export class UnloadablePackages {
  private readonly failed = new Map<string, { package: string; failure: Failure }>();
  private readonly packageOf: (id: string) => string | null;

  constructor(packageOf: (id: string) => string | null) {
    this.packageOf = packageOf;
  }

  follow(event: CharacterEvent): void {
    if (event.kind === 'failed') return this.rendererSaid(event.id, { code: event.reason, ...(event.detail !== undefined && { detail: event.detail }) });
    this.failed.delete(event.id);
    if (event.kind === 'current' && event.fallback !== undefined) {
      const { requested, ...failure } = event.fallback;
      this.rendererSaid(requested, failure);
    }
  }

  /** Whether the package `id` has now is one that did not load. */
  has(id: string): boolean { return this.failed.has(id) && this.of(id, this.packageOf(id) ?? '') !== null; }

  /** Why the renderer did not load `id` from the package file `pkg`; null when it was not told so of that file. */
  of(id: string, pkg: string): Failure | null {
    const kept = this.failed.get(id);
    if (kept === undefined) return null;
    if (kept.package === pkg) return kept.failure;
    this.failed.delete(id);
    return null;
  }

  private rendererSaid(id: string, failure: Failure): void {
    if (PACKAGE_CODES.has(failure.code)) this.record(id, failure);
  }

  record(id: string, failure: Failure): void {
    const pkg = this.packageOf(id);
    if (pkg !== null) this.failed.set(id, { package: pkg, failure });
  }
}
