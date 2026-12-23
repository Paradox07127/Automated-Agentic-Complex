// The ops of `window.agenticComplex` (ops.json): `on` lists the surfaces whose page may call one.
import table from './ops.json' with { type: 'json' };

export type Surface = 'main' | 'stack' | 'onboarding';
/** A `watch` op subscribes to a value, a `stream` op to agentd's events; a `sync` one returns before it has run; `internal` is
 *  the shim's own, no member of the bridge. */
type Kind = 'watch' | 'sync' | 'stream' | 'internal';

const rows = Object.entries(table.ops) as [string, { on: Surface[]; kind?: Kind }][];
const names = (where: (row: { on: Surface[]; kind?: Kind }) => boolean): string[] => rows.filter(([, row]) => where(row)).map(([name]) => name);

export const BRIDGE_OPS: readonly string[] = names((row) => row.kind !== 'internal');
export const opsOfKind = (kind: Kind): string[] => names((row) => row.kind === kind);
export const opsOn = (surface: Surface): ReadonlySet<string> => new Set(names((row) => row.on.includes(surface)));
/** A `'host:…'` bit is on only when the native host has what it names. */
export const SURFACE_CAPABILITIES: Readonly<Record<Surface, Readonly<Record<string, boolean | string>>>> = table.capabilities;
