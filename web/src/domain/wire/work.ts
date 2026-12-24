// agentd wire shapes for her work, pending items, sessions and runs (see index.ts).
import type {
  AgentInteractionsResponse, AgentRunItemsResponse, AgentRunsResponse, ApprovalsResponse, SessionsResponse, WorkResponse,
} from '../../bridge/agentd-routes.generated';

export type WireWork = WorkResponse['work'][number];

export type WireApproval = ApprovalsResponse['approvals'][number];

/** `agent`: she handed it over with work_start; `utterance` is then the user's words that turn. */
export type DispatchSource = NonNullable<WireApproval['dispatch']>['source'];

export type CwdFrom = NonNullable<NonNullable<WireApproval['dispatch']>['cwd_from']>;

export type WireInteraction = AgentInteractionsResponse['requests'][number];

export type WireSession = SessionsResponse['sessions'][number];

export type WireRun = AgentRunsResponse['runs'][number];

export type WireRunItem = AgentRunItemsResponse['items'][number];
