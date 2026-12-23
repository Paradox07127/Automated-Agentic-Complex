// The page's bridge type (web/src/bridge/protocol.ts) as one entry per op: its dotted name, what its handler is given and what it answers.
import type { AgenticComplexBridge } from '../../../../web/src/bridge/protocol.ts';

/** What crosses to the page for a member returning `R`: nothing for a void one, null for a subscription, whose unsubscribe the shim makes. */
type Answer<R> = R extends Promise<infer V> ? Answer<V> : R extends (() => void) | void ? null | void : R;

/** A page's arguments as they reach the handler: undefined for one left out, the shim's id for a subscription. */
type Sent<A, R> = R extends () => void ? [id: number] : { [I in keyof A]: A[I] };

type Members<T, P extends string = ''> = { [K in keyof T & string]: T[K] extends (...args: infer A) => infer R ? { op: `${P}${K}`; args: Sent<A, R>; answer: Answer<R> }
  : T[K] extends object ? Members<T[K], `${P}${K}.`> : never }[keyof T & string];

/** The shim's own ops, which no page calls. */
type ShimOp = 'events.unsubscribe' | 'feed.unsubscribe' | 'diag.unsubscribe';

/** An overloaded member, of which inference sees the last signature only. `paths`: the preload's, for the dropped Files. */
type Overloaded = { op: 'character.import'; args: [request: unknown, paths: string[] | undefined]; answer: unknown };

type Member = Exclude<Members<AgenticComplexBridge>, { op: Overloaded['op'] }> | Overloaded;
export type OpName = Member['op'] | ShimOp;
export type OpAnswer<N extends OpName> = N extends ShimOp ? null : Extract<Member, { op: N }>['answer'];
export type OpArgs<N extends OpName> = N extends ShimOp ? [id: number] : Extract<Member, { op: N }>['args'];
