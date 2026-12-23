import { createContext, useContext } from 'react';
import type { Capabilities, PermissionState } from '../../bridge';
import { fromRuntimePublic } from '../../domain/adapt';
import type { WireBlacklist, WireRuntimePublic } from '../../domain/wire';
import type { DiagView } from './diag';
import type { PermRow } from './perms';
import type { SettingsModel } from './model';
import type { Native, SchemaRow } from './native';
import type { GroupId } from '../../domain/pageTabs';
import type { WireModelSettings, WireScope } from './wire';
import type { Go } from '../../shell/nav';
import type { PermissionKind } from '../../../../protocol/ui-bridge/shell.mts';

/** `/character/runtime` as one row per backend, with the reply it came from. */
export type RuntimeView = ReturnType<typeof fromRuntimePublic> & { wire: WireRuntimePublic };

export const runtimeView = (w: WireRuntimePublic): RuntimeView => ({ ...fromRuntimePublic(w), wire: w });

/** `purged`: an exclusion deleted recorded data, so every page's reads of it are dropped. */
export type Reloadable = 'runtime' | 'models' | 'diag' | 'blacklist' | 'scopes' | 'purged';

/** A group's 恢复这一页的默认值: how many rows it puts back, whether a save is still out, and the call. */
export interface PageReset {
  n: number;
  busy: boolean;
  run: () => void;
}

export interface SettingsCtxValue {
  model: SettingsModel;
  /** This group is read-only (agentd down for an agentd group, or config.json unreadable for a native one). */
  ro: boolean;
  roReason?: string;
  agentdOff: boolean;
  /** config.json could not be read; absent outside the page. */
  nativeErr?: boolean;
  hl: string | null;
  /** The settings page: rows hand their description to the page's foot line. */
  foot?: boolean;
  /** The row the keyboard, a search hit or a link is on. */
  sel?: string | null;
  demo: string | null;
  item: string | null;
  caps: Readonly<Capabilities>;
  /** config.json rows from the shell; null until read or when it cannot be read. */
  native: Native | null;
  /** The native schema alone, which still reads when config.json does not (option labels of a read-only group). */
  schema?: Record<string, SchemaRow> | null;
  runtime: RuntimeView | null;
  runtimeChecking: boolean;
  recheckRuntime: () => Promise<RuntimeView | null>;
  models: WireModelSettings | null;
  diag: DiagView;
  blacklist: WireBlacklist | null;
  scopes: WireScope[] | null;
  reload: (what: Reloadable) => void;
  perms: PermRow[];
  recheckPerms: (kind?: PermissionKind) => Promise<PermissionState | null>;
  /** Rows that need the user's attention, and why; their groups' tabs carry the orange mark. Absent outside the page. */
  attention?: Readonly<Record<string, string>>;
  goRow: (id: string, group?: GroupId) => void;
  goPage: Go;
  /** The character group's 恢复这一页的默认值, shown in the page's foot; absent outside the page. */
  pageReset?: PageReset | null;
  setPageReset?: (r: PageReset | null) => void;
}

export const SettingsCtx = createContext<SettingsCtxValue | null>(null);

export function useSettings(): SettingsCtxValue {
  const v = useContext(SettingsCtx);
  if (!v) throw new Error('useSettings outside SettingsCtx');
  return v;
}
