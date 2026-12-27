// The shell's check of what the renderer and the platform helper send: a value against the JSON Schema of its definition,
// in kind, required keys, enum, const and fixed tuple sizes.
import { isObject } from './json.ts';

export type Shape = {
  type?: string | string[]; required?: string[]; enum?: unknown[]; const?: unknown; properties?: Record<string, Shape>;
  items?: Shape; prefixItems?: Shape[]; length?: number; anyOf?: Shape[]; additionalProperties?: Shape;
  /** `#/types/<name>`; beside it `type` says only whether null fits too. */
  $ref?: string;
};

const TYPES = '#/types/';

const kindFits = (kind: string, v: unknown): boolean =>
  kind === 'null' ? v === null : kind === 'array' ? Array.isArray(v) : kind === 'integer' ? Number.isInteger(v)
    : kind === 'object' ? isObject(v) : typeof v === kind;
const same = (a: unknown, b: unknown): boolean => a === b || (typeof a === 'object' && JSON.stringify(a) === JSON.stringify(b));

/** The path to the broken place, as it is written after its parent's, and what it breaks. */
type Break = [path: string, what: string];

function broken(s: Shape, v: unknown, types: Record<string, Shape>): Break | null {
  const kinds = typeof s.type === 'string' ? [s.type] : s.type;
  if (s.$ref !== undefined && !(v === null && kinds?.includes('null'))) return broken(types[s.$ref.slice(TYPES.length)]!, v, types);
  if (s.anyOf) {
    const found = s.anyOf.map((b) => broken(b, v, types));
    if (!found.includes(null)) return found[0]!;
  }
  if ('const' in s && !same(s.const, v)) return ['', `expected ${JSON.stringify(s.const)}`];
  if (s.enum && !s.enum.some((option) => same(option, v))) return ['', `expected one of ${JSON.stringify(s.enum)}`];
  if (kinds && !kinds.some((kind) => kindFits(kind, v))) return ['', `expected ${kinds.join(' or ')}`];
  if (isObject(v)) {
    const missing = s.required?.find((key) => !Object.hasOwn(v, key));
    if (missing !== undefined) return ['', `missing ${missing}`];
    for (const key in v) {
      const sub = s.properties && Object.hasOwn(s.properties, key) ? s.properties[key] : s.additionalProperties;
      const b = sub && broken(sub, v[key], types);
      if (b) return [`.${key}${b[0]}`, b[1]];
    }
  } else if (Array.isArray(v)) {
    if (s.length !== undefined && v.length !== s.length) return ['', `expected ${s.length} items`];
    for (const [i, item] of v.entries()) {
      const sub = s.prefixItems?.[i] ?? s.items;
      const b = sub && broken(sub, item, types);
      if (b) return [`[${i}]${b[0]}`, b[1]];
    }
  }
  return null;
}

/** The first place `v` breaks `s`, whose `$ref`s are in `types`; null when it fits. */
export function schemaProblem(s: Shape, v: unknown, types: Record<string, Shape> = {}): string | null {
  const b = broken(s, v, types);
  return b && (b[0] === '' ? b[1] : `${b[0].replace(/^\./, '')}: ${b[1]}`);
}
