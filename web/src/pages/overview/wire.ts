import type { CommitmentsResponse } from '../../bridge/agentd-routes.generated';

/** One reminder; times are epoch seconds. `due_at` is null while a `trigger` waits for its event, `repeat` null for one that fires once,
 *  `series_at` a snoozed repeating one's own time, `seen_at` and `handled_at` when what last came due was shown and answered. */
export type WireCommitment = CommitmentsResponse['commitments'][number];
