/** A trace event (agentd traces/trace_format.py); its text values are `{len, head}` only. */
export interface TraceEvent {
  v: number;
  event_id: string;
  trace_id: string;
  turn_id: string | null;
  turn_generation: number | null;
  span_id: string;
  parent_span_id: string | null;
  causation_id: string | null;
  producer: string;
  producer_epoch: number;
  seq: number;
  kind: string;
  t_wall: string;
  t_mono_ms: number;
  t_recv_wall?: string;
  duration_ms?: number;
  status: string;
  attrs: Record<string, unknown>;
}
