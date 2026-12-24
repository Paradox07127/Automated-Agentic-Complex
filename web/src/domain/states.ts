// State unions shared by every page, chart and fixture. Values follow the agentd field values.

/** Run or role state: presence `role.state` plus `/agent/runs` state. */
type RunState =
  | 'queued'
  | 'thinking'
  | 'running_tool'
  | 'running'
  | 'awaiting_input'
  | 'awaiting_approval'
  | 'succeeded'
  | 'failed'
  | 'error'
  | 'cancelled'
  | 'interrupted'
  | 'idle'
  | 'waiting_user'
  | 'completed';

/** What a piece of her work is at (`/work`). */
export type WorkState = 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'stopped';

/** `/sessions` state: registry effective_state for external sessions, own.py states for own ones. */
export type SessionState = 'running' | 'awaiting_approval' | 'awaiting_input' | 'error' | 'idle' | 'accepted' | 'thinking' | 'running_tool' | 'interrupted';

/** Kind of an item waiting for the user. */
export type PendingKind = 'approval' | 'question';

/** Plan step status (`/feed plan steps[].status`). */
export type StepStatus = 'pending' | 'in_progress' | 'waiting' | 'completed' | 'failed';

/** Trace turn result (diag timeline, turn waterfall header). */
export type TurnResult = 'ok' | 'failed' | 'interrupted' | 'skipped' | 'running' | 'unknown';

/** NodeChain node state (delivery chain, link health, hook chain, kernel chain, run step track fallback). */
export type NodeState = 'done' | 'ok' | 'current' | 'waiting' | 'broken' | 'unreachable' | 'todo';

/** Tone of a banner, toast or log line. */
export type Severity = 'danger' | 'warning' | 'info' | 'success' | 'neutral';

/** memory.py SOURCES. */
export type MemorySource = 'asserted_by_user' | 'confirmed_by_user' | 'observed_context' | 'inferred_hypothesis';

/** memory.py KINDS. */
export type FactKind = 'fact' | 'preference' | 'experience' | 'agreement' | 'name' | 'birthday';

/** `/character/runtime` backend (integration.py available_backends). */
export type RuntimeBackend = 'codex' | 'pi' | 'acp' | 'claude';

/** Colour family of a state. */
export type VisualTone = 'ok' | 'failed' | 'warning' | 'waiting' | 'running' | 'idle' | 'cancelled';

/** Shape channel of a state: ring+pulse, hollow frame+◆, ▲, ■, ✓, □, dot. */
export type VisualShape = 'ring' | 'diamond' | 'triangle' | 'square' | 'check' | 'hollow-square' | 'dot';

/** Every state value `stateVisual` understands. */
export type VisualStateKey =
  | RunState
  | SessionState
  | StepStatus
  | TurnResult
  | NodeState
  | WorkState
  | 'warning'
  | 'skipped'
  | 'blocked'
  | 'paused';
