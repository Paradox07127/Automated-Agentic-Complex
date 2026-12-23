import type { QueryClient } from '@tanstack/react-query';
import { getBridge, type SettingSchema } from '../../bridge';
import type { Opt, Vals } from './fields';

export type SchemaRow = SettingSchema;

export interface Native {
  rows: Record<string, SchemaRow>;
  saved: Vals;
  /** Per-id notes from the shell, e.g. a hot key in config.json it could not read. */
  statuses: Record<string, string>;
  statusActions?: Record<string, string[]> | undefined;
}

/** The rows by id, readable also when config.json is not. */
export const SCHEMA_QUERY = {
  queryKey: ['settings', 'schema'],
  queryFn: async (): Promise<Record<string, SchemaRow>> => Object.fromEntries((await getBridge().settings.schema()).map((r) => [r.id, r])),
};

/** Schema (joining a read of it under way) and saved values; rejects when config.json cannot be read. */
export async function loadNative(qc: QueryClient): Promise<Native> {
  const [rows, snap] = await Promise.all([qc.fetchQuery(SCHEMA_QUERY), getBridge().settings.read()]);
  return { rows, saved: snap.saved, statuses: snap.statuses, statusActions: snap.statusActions };
}

export const optionsOf = (row: SchemaRow | undefined): Opt[] => row?.options ?? [];

/** Schema defaults of the rows in these groups (「恢复默认」). */
export function defaultsOf(native: Native, groups: readonly string[]): Vals {
  return Object.fromEntries(Object.values(native.rows).filter((r) => groups.includes(r.group)).map((r) => [r.id, r.default]));
}
