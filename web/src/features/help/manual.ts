// Unified single source of truth: re-exports docs/manual entries from features/codex/data to avoid duplicate bundling.
export {
  BUILTIN_ENTRIES as MANUAL,
  codexEntry as manualEntry,
} from '../codex/data';
