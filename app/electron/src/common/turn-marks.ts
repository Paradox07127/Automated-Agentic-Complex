// The T1 `ui.submitted`, `ui.ack` and `ui.first_text` of the lines the shell hands to agentd's `POST /say`.
import { parseJson } from './json.ts';
import type { StreamEvent } from './page.ts';

/** Unix seconds and monotonic milliseconds of one moment. */
export interface Mark { wall: number; monoMs: number }

export const markNow = (): Mark => ({ wall: Date.now() / 1000, monoMs: Math.floor(performance.now()) });

/** kind, trace_id, turn_id (the line id), turn_generation, moment. */
type MarkEmit = (kind: string, traceId: string, turnId: string, generation: number, at: Mark) => void;

const MAX_WAITING = 32;

export class TurnMarks {
  private readonly emit: MarkEmit;
  private readonly now: () => Mark;
  /** Accepted lines waiting for their first text, oldest first. */
  private waiting: { lineId: string; traceId: string; generation: number }[] = [];

  constructor(emit: MarkEmit, now: () => Mark = markNow) {
    this.emit = emit;
    this.now = now;
  }

  /** A feed event, of which only a `line` with text counts. */
  feed(e: StreamEvent): void {
    if (e.event !== 'line') return;
    const line = parseJson(e.data) as { line_id?: unknown; text_delta?: unknown } | null;
    if (typeof line?.text_delta !== 'string' || line.text_delta === '') return;
    const index = this.waiting.findIndex((w) => w.lineId === line.line_id);
    if (index < 0) return;
    const { lineId, traceId, generation } = this.waiting.splice(index, 1)[0]!;
    this.emit('ui.first_text', traceId, lineId, generation, this.now());
  }

  /** A 202 body of `POST /say` (or `/conversations/:id/messages`) sent at `submittedAt`. */
  acceptedBody(status: number, body: Record<string, unknown> | null, submittedAt: Mark): void {
    if (status !== 202 || typeof body?.line_id !== 'string' || typeof body.trace_id !== 'string' || !Number.isInteger(body.generation)) return;
    const { line_id: lineId, trace_id: traceId } = body, generation = body.generation as number;
    this.emit('ui.submitted', traceId, lineId, generation, submittedAt);
    this.emit('ui.ack', traceId, lineId, generation, this.now());
    this.waiting.push({ lineId, traceId, generation });
    if (this.waiting.length > MAX_WAITING) this.waiting.shift();
  }
}
