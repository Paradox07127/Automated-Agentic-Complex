// Trace events only the diag page reads, as agentd sends them; the /diag/state blocks are in domain/wire.
/** A `trace` or `decision` item of the diag stream (server.py `_trace`); `at` is when agentd published it. */
export interface WireDiagItem {
  event_id: string | null;
  trace_id: string;
  turn_id: string | null;
  kind: string;
  producer: string;
  status: string;
  duration_ms: number | null;
  at: string;
  attrs: Record<string, unknown>;
}
