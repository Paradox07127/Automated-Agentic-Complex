import type { SettingSchema } from '../../bridge';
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

export const optionsOf = (row: SchemaRow | undefined): Opt[] => row?.options ?? [];

const KEPT: ReadonlySet<string> = new Set(SETTINGS.filter((s) => s.keep).map((s) => s.id));

/** The schema defaults 恢复全部默认设置 saves. */
export const defaultsOf = (native: Native): Vals => Object.fromEntries(Object.values(native.rows).filter((r) => !KEPT.has(r.id)).map((r) => [r.id, r.default]));
