// agentd wire shapes for tasks, pending items, deliveries, sessions, goals and runs (see index.ts).
import type {
  AgentDeliveriesResponse, AgentInteractionsResponse, AgentRunItemsResponse, AgentRunsResponse, AgentTaskDetailResponse, AgentTasksResponse,
  ApprovalsResponse, SessionsResponse, TasksResponse,
} from '../../bridge/agentd-routes.generated';

export type WireApproval = ApprovalsResponse['approvals'][number];

/** `agent`: she proposed it with dispatch_session; `utterance` is then the user's words that turn. */
export type DispatchSource = NonNullable<WireApproval['dispatch']>['source'];

export type CwdFrom = NonNullable<NonNullable<WireApproval['dispatch']>['cwd_from']>;

export type WireInteraction = AgentInteractionsResponse['requests'][number];

export type WireDelivery = AgentDeliveriesResponse['deliveries'][number];

export type WireTaskRow = AgentTasksResponse['tasks'][number];

export type WireLedgerTask = TasksResponse['tasks'][number];

export type WireSession = SessionsResponse['sessions'][number];


export type WireRun = AgentRunsResponse['runs'][number];

export type WireTaskDetail = AgentTaskDetailResponse;

export type WireRunItem = AgentRunItemsResponse['items'][number];
