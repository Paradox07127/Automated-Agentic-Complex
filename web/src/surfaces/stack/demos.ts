// Screenshot-able card and session states of the desktop panels: open `stack.html#/bubble?demo=<name>` (or another panel
// of stack.tsx, such as `#/chip` or `#/cards`, plus `still=1`, `theme=light|dark`).

interface StackUiPreset {
  /** Mock scenario from `stackScenario()` that the fake bridge pushes to the page. */
  scenario: string;
  /** Presence session rows from `stackSessions()` instead of the shared fixtures. */
  sessions?: 'one' | 'between' | 'three' | 'approval' | 'question' | 'danger';
}

const STACK_PRESETS: Record<string, StackUiPreset> = {
  default: { scenario: 'default' },
  proto: { scenario: 'proto' },
  question: { scenario: 'question' },
  'role-approval': { scenario: 'role-approval' },
  review: { scenario: 'review' },
  'coding-review': { scenario: 'coding-review' },
  delivery: { scenario: 'delivery' },
  notices: { scenario: 'notices' },
  'task-error': { scenario: 'task-error' },
  timeout: { scenario: 'timeout' },
  history: { scenario: 'history' },
  collapsed: { scenario: 'collapsed' },
  empty: { scenario: 'empty' },
  // Its approvals and reminder are the status column's own (bridge/fake/desktop.ts), not stack cards.
  many: { scenario: 'empty' },
  'session-one': { scenario: 'empty', sessions: 'one' },
  'session-between': { scenario: 'empty', sessions: 'between' },
  sessions: { scenario: 'empty', sessions: 'three' },
  'session-approval': { scenario: 'session-approval', sessions: 'approval' },
  'session-question': { scenario: 'session-question', sessions: 'question' },
  'session-danger': { scenario: 'session-danger', sessions: 'danger' },
  offline: { scenario: 'offline' },
};

/** Preset for a demo name; unknown names fall back to the default stack. */
export function presetFor(name: string | null): StackUiPreset {
  return (name && STACK_PRESETS[name]) || STACK_PRESETS.default!;
}
