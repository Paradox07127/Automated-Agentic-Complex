// A port of agent/agentd/infra/schema.py `problems`; keep the two in step.

export interface Schema {
  type?: string | string[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: false | Schema;
  propertyNames?: Schema;
  items?: false | Schema;
  prefixItems?: Schema[];
  minItems?: number;
  enum?: unknown[];
  const?: unknown;
  anyOf?: Schema[];
  examples?: unknown[];
  minimum?: number;
  maximum?: number;
}

const KINDS: Record<string, (v: unknown) => boolean> = {
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  array: Array.isArray,
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number',
  integer: Number.isInteger,
  boolean: (v) => typeof v === 'boolean',
  null: (v) => v === null,
};
const KEYWORDS = new Set(['type', 'properties', 'required', 'additionalProperties', 'propertyNames', 'items', 'prefixItems', 'minItems', 'enum', 'const', 'anyOf', 'examples', 'description', 'minimum', 'maximum']);

const kind = (value: unknown) => ['null', 'boolean', 'integer', 'number', 'string', 'array', 'object'].find((k) => KINDS[k]?.(value)) ?? typeof value;

/** Each `<path>: <what>` where value breaks schema; a value that matches no anyOf branch gets the problems of the closest branch. */
export function problems(schema: Schema, value: unknown, path = ''): string[] {
  const name = path || '$';
  const unknown = Object.keys(schema).filter((k) => !KEYWORDS.has(k));
  if (unknown.length > 0) throw new Error(`${name}: keywords outside the subset: ${unknown.join(', ')}`);
  if (schema.anyOf) {
    const found = schema.anyOf.map((branch) => problems(branch, value, path));
    if (found.every((f) => f.length > 0)) return found.reduce((best, f) => (f.length < best.length ? f : best));
  }
  if ('const' in schema && value !== schema.const) return [`${name}: expected ${JSON.stringify(schema.const)}`];
  if (schema.enum && !schema.enum.includes(value)) return [`${name}: expected one of ${JSON.stringify(schema.enum)}`];
  if (schema.type !== undefined) {
    const kinds = typeof schema.type === 'string' ? [schema.type] : schema.type;
    if (!kinds.some((k) => KINDS[k]?.(value))) return [`${name}: expected ${kinds.join(' or ')}, got ${kind(value)}`];
  }
  if (typeof value === 'number') {
    if (value < (schema.minimum ?? -Infinity)) return [`${name}: below ${schema.minimum}`];
    if (value > (schema.maximum ?? Infinity)) return [`${name}: above ${schema.maximum}`];
  }
  if (KINDS.object?.(value)) {
    const record = value as Record<string, unknown>;
    const properties = schema.properties ?? {};
    const found = (schema.required ?? []).filter((key) => !Object.hasOwn(record, key)).map((key) => `${name}: missing ${key}`);
    for (const [key, item] of Object.entries(record)) {
      const child = path ? `${path}.${key}` : key;
      if (schema.propertyNames) found.push(...problems(schema.propertyNames, key, child));
      const own = properties[key];
      if (own) found.push(...problems(own, item, child));
      else if (schema.additionalProperties === false) found.push(`${child}: not allowed`);
      else found.push(...problems(schema.additionalProperties ?? {}, item, child));
    }
    return found;
  }
  if (Array.isArray(value)) {
    const few = value.length < (schema.minItems ?? 0) ? [`${name}: expected at least ${schema.minItems} items`] : [];
    return [...few, ...value.flatMap((item, index) => {
      const own = schema.prefixItems?.[index] ?? schema.items;
      return own === false ? [`${path}[${index}]: not allowed`] : own ? problems(own, item, `${path}[${index}]`) : [];
    })];
  }
  return [];
}
