import type { QueryClient } from '@tanstack/react-query';
import { getBridge, type SettingSchema } from '../../bridge';
import { SETTINGS } from '../../../../protocol/settings/settings.generated.mts';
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

const KEPT: ReadonlySet<string> = new Set(SETTINGS.filter((s) => s.keep).map((s) => s.id));

/** The schema defaults 恢复默认设置 saves. */
export const defaultsOf = (native: Native): Vals => Object.fromEntries(Object.values(native.rows).filter((r) => !KEPT.has(r.id)).map((r) => [r.id, r.default]));
