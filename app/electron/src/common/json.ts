/** A plain JSON object: not null and not an array. */
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `v` as a plain JSON object, or null when it is not one. */
export const asObject = (v: unknown): Record<string, unknown> | null => (isObject(v) ? v : null);

/** `v` when it is a finite number, else null. */
export const finiteNumber = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

const encoder = new TextEncoder();
/** `s`'s length in UTF-8 bytes. */
export const utf8Bytes = (s: string): number => encoder.encode(s).length;
