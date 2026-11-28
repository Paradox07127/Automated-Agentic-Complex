/** A plain JSON object: not null and not an array. */
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `v` as a plain JSON object, or null when it is not one. */
export const asObject = (v: unknown): Record<string, unknown> | null => (isObject(v) ? v : null);
