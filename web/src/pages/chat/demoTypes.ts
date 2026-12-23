import type { TraceEvent } from '../../bridge/traceEvents';
import type { WireFact, WireTraceTurn } from '../../domain/wire';

export type DemoFact = Pick<WireFact, 'fact_id' | 'text' | 'recent_uses'>;

export interface ChatDemoSource {
  rows: WireTraceTurn[];
  events: Record<string, TraceEvent[]>;
  facts: DemoFact[];
  /** turn_id → facts that turn's memory run added. */
  learned: Record<string, string[]>;
}
