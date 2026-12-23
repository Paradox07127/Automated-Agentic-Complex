// The page's bridge type (web/src/bridge/protocol.ts) as one entry per op: its dotted name and what its handler answers.
import type { AgenticComplexBridge } from '../../../../web/src/bridge/protocol.ts';

/** What crosses to the page for a member returning `R`: nothing for a void one, null for a subscription, whose unsubscribe the shim makes. */
type Answer<R> = R extends Promise<infer V> ? Answer<V> : R extends (() => void) | void ? null | void : R;

type Members<T, P extends string = ''> = { [K in keyof T & string]: T[K] extends (...args: never[]) => infer R ? { op: `${P}${K}`; answer: Answer<R> }
  : T[K] extends object ? Members<T[K], `${P}${K}.`> : never }[keyof T & string];

/** The shim's own ops, which no page calls. */
type ShimOp = 'events.unsubscribe' | 'feed.unsubscribe' | 'diag.unsubscribe';

type Member = Members<AgenticComplexBridge>;
export type OpName = Member['op'] | ShimOp;
export type OpAnswer<N extends OpName> = N extends ShimOp ? null : Extract<Member, { op: N }>['answer'];
