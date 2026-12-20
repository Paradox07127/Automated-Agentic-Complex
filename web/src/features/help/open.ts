import type { CodexOpenDetail } from '../codex/types';

/** Window event that opens the embedded Endfield Codex & System Notice modal. */
export const OPEN_HELP = 'agentic-complex:help-open';

export const openHelp = (detail?: CodexOpenDetail): void =>
  void window.dispatchEvent(new CustomEvent<CodexOpenDetail | undefined>(OPEN_HELP, { detail }));
