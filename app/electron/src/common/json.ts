/** A plain JSON object: not null and not an array. */
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const encoder = new TextEncoder();
/** `s`'s length in UTF-8 bytes. */
export const utf8Bytes = (s: string): number => encoder.encode(s).length;

/** Narrows `code` to one of `list`. */
export const oneOf = <T extends string>(list: readonly T[], code: unknown): code is T => (list as readonly unknown[]).includes(code);

/** `text` parsed as JSON, or null when it is not JSON. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
export const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);

/** The first `n` Unicode scalars, counted as agentd counts. */
export const cut = (s: string, n: number): string => [...s].slice(0, n).join('');

/** A string of 1 to `max` UTF-8 bytes. */
export const isKey = (v: unknown, max = 128): v is string => typeof v === 'string' && v !== '' && utf8Bytes(v) <= max;

/** A number that is not NaN or infinite. */
export const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
