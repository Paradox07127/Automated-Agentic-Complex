// Small value helpers the pages and the shell both use.

/** `v` within `lo`..`hi`; `lo` when `hi` is below it. */
export const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), Math.max(lo, hi));

/** `v` as a plain JSON object, or null when it is not one (null, an array, a primitive). */
export const asObject = (v: unknown): Record<string, unknown> | null =>
  (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** `v` when it is a non-empty string, else null. */
export const nonEmptyString = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** `v` when it is a finite number, else null. */
export const finiteNumber = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** A thrown value as one line of text: an Error's message, anything else as a string. */
export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A path's segments for display, split on both `/` and `\`: `C:\w\repo` gives C:, w, repo; a UNC path drops its leading `\\`. */
export const pathParts = (path: string): string[] => path.split(/[\\/]+/).filter(Boolean);

/** The last non-empty path component, by either separator; `path` itself when it has none. */
export const baseName = (path: string): string => pathParts(path).at(-1) ?? path;
