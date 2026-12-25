import i18next from '../../i18n';

const among = <T extends string>(ids: readonly T[], id: string): id is T => (ids as readonly string[]).includes(id);

/** Turn end states worth a word at the reply's end: history.py STATES, and turnsToMessages' `removed`. */
const TURN_STATE = ['cancelled', 'interrupted', 'failed', 'removed'] as const;
export const turnState = (state: string): string | undefined => (among(TURN_STATE, state) ? i18next.t(`chat:turn.state.${state}`) : undefined);

/** Turn sources other than typed text (history.py SOURCES). */
const TURN_SOURCE = ['voice', 'proactive', 'announce', 'ritual', 'gift', 'tap'] as const;
export const turnSource = (source: string): string | undefined => (among(TURN_SOURCE, source) ? i18next.t(`chat:turn.source.${source}`) : undefined);

/** The word for a run's end (`agent_run` phase and outcome). */
export function runEndLabel(phase: string, outcome: string | null): string {
  if (phase !== 'completed') return turnState(phase) ?? phase;
  return i18next.t(outcome === 'failed' ? 'common:status.failed' : 'common:status.completed');
}
