// What the renderer said of a character's package it did not load, as character.list marks her: kept until a launch or
// switch shows her, or the catalog names another package file for her.
import type { Failure } from '../../common/c3.ts';
import type { CharacterEvent } from '../../common/switch.ts';
import { readCatalogDocument } from '../catalog.ts';

/** The renderer's codes for a package it does not load (protocol/errors/errors.json). */
const PACKAGE_CODES: ReadonlySet<string> = new Set(['load_failed', 'pack_rejected', 'pack_frame_missing', 'pack_clip_missing',
  'expression_mapping_unadaptable']);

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

  /** Every character event of the host link. */
  follow(event: CharacterEvent): void {
    if (event.kind === 'failed') return this.record(event.id, { code: event.reason, ...(event.detail !== undefined && { detail: event.detail }) });
    this.failed.delete(event.id);
    if (event.kind === 'current' && event.fallback !== undefined) {
      const { requested, ...failure } = event.fallback;
      this.record(requested, failure);
    }
  }

  /** Why the renderer did not load `id` from the package file `pkg`; null when it was not told so of that file. */
  of(id: string, pkg: string): Failure | null {
    const kept = this.failed.get(id);
    if (kept === undefined) return null;
    if (kept.package === pkg) return kept.failure;
    this.failed.delete(id);
    return null;
  }

  private record(id: string, failure: Failure): void {
    if (!PACKAGE_CODES.has(failure.code)) return;
    const pkg = this.packageOf(id);
    if (pkg !== null) this.failed.set(id, { package: pkg, failure });
  }
}
