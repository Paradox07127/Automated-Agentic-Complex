// Unified single source of truth: re-exports docs/manual entries from features/codex/data to avoid duplicate bundling.
export {
  BUILTIN_ENTRIES as MANUAL,
  CODEX_GROUPS as MANUAL_GROUPS,
  codexEntry as manualEntry,
  codexGroupEntries as groupEntries,
  codexPageEntries as pageEntries,
} from '../codex/data';
export type { CodexEntry as ManualEntry, CodexGroup as ManualGroup } from '../codex/types';
