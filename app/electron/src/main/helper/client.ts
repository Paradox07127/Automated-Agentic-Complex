// The main process's half of C12 (protocol/C12-platform-helper): NDJSON requests to the platform helper, their answers
// and the helper's events, the per-op timeouts with `cancel`, and the checks that make the helper count as broken.
import spec from '../../../../../protocol/C12-platform-helper/ops.json' with { type: 'json' };
import { isObject } from '../../common/json.ts';
import type { HelperAnswer, HelperError, HelperFailure } from '../../common/push-to-talk.ts';
import { isHelperResult, type HelperOp } from './ops.generated.ts';

export const PROTOCOL = spec.protocol;
export const MAX_LINE_BYTES = spec.max_line_bytes;

export interface HelperEvent { event: string; seq: number; data: Record<string, unknown> }

const OPS = spec.ops as Record<string, { timeout_ms: number }>;

/** The op's `timeout_ms` of ops.json; ops this build does not know get the longest session op's. */
export function timeoutMs(op: string): number {
  return OPS[op]?.timeout_ms ?? OPS.hello!.timeout_ms;
}

/** The main process's own errors, which never come from the helper. */
export function localError(code: 'helper_exited' | 'helper_timeout' | 'protocol_error', message: string): HelperFailure {
  return { ok: false, error: { code, message } };
}

/** An answer as it came, before its op's type is known. */
type Reply = { ok: true; result: Record<string, unknown> } | HelperFailure;

/** The same op this many times in a row without an answer in time: the helper is stuck. */
const STUCK_TIMEOUTS = 3;

export interface ConnectionOptions {
  write: (line: string) => void;
  /** An illegal message or a stuck helper; the connection is dead after it. */
  onBroken: (reason: string) => void;
  onEvent?: (event: HelperEvent) => void;
  /** Multiplies every timeout but hello's; tests shorten them. A loaded machine can take longer than a shortened hello to start a process. */
  timeScale?: number;
}

/** One helper process's session: ids, answers, timeouts and events. */
export class HelperConnection {
  private readonly options: ConnectionOptions;
  private lastId = 0;
  /** The last event's seq; the helper counts from 1. */
  private lastSeq = 0;
  private readonly pending = new Map<number, { op: string; resolve: (r: Reply) => void; timer: ReturnType<typeof setTimeout> }>();
  /** Requests that timed out or were given up; their late answers are dropped. */
  private readonly abandoned = new Set<number>();
  private readonly timeouts = new Map<string, number>();
  /** The bytes of the line not yet ended, as they came, and their count. */
  private parts: Buffer[] = [];
  private partBytes = 0;
  private events: ReadonlySet<string> = new Set();
  private broken = false;

  constructor(options: ConnectionOptions) {
    this.options = options;
  }

  /** The events `hello` listed; any other event is illegal. */
  set helloEvents(events: readonly string[]) {
    this.events = new Set(events);
  }

  get inFlight(): number {
    return this.pending.size;
  }

  /** `signal`'s abort sends `cancel` for this request; the request still settles with the helper's own answer to it. */
  request<K extends HelperOp>(op: K, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<HelperAnswer<K>> {
    if (this.broken) return Promise.resolve(localError('helper_exited', 'the helper is not running'));
    const id = ++this.lastId;
    const line = `${JSON.stringify({ v: PROTOCOL, id, op, params })}\n`;
    // The helper ends itself on a longer line, so the request goes no further than here.
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
      return Promise.resolve({ ok: false, error: { code: 'bad_request', message: 'the request is longer than max_line_bytes' } });
    }
    // answer() lets through only a result that fits op's.
    return new Promise<Reply>((resolve) => {
      const timer = setTimeout(() => this.timedOut(id), timeoutMs(op) * (op === 'hello' ? 1 : this.options.timeScale ?? 1));
      const cancel = () => void this.request('cancel', { target: id });
      signal?.addEventListener('abort', cancel, { once: true });
      this.pending.set(id, { op, timer, resolve: (r) => {
        signal?.removeEventListener('abort', cancel);
        resolve(r);
      } });
      this.options.write(line);
    }) as Promise<HelperAnswer<K>>;
  }

  /** stdout bytes as they come; each chunk is scanned once, and a line's parts are joined only once it ends. */
  feed(chunk: Buffer): void {
    if (this.broken) return;
    let start = 0;
    for (let newline = chunk.indexOf(0x0a); newline !== -1 && !this.broken; newline = chunk.indexOf(0x0a, start)) {
      if (this.partBytes + newline - start + 1 > MAX_LINE_BYTES) return this.fail('a line is longer than max_line_bytes');
      const end = chunk.subarray(start, newline);
      const line = (this.parts.length === 0 ? end : Buffer.concat([...this.parts, end])).toString('utf8');
      this.parts = [];
      this.partBytes = 0;
      start = newline + 1;
      this.line(line);
    }
    if (this.broken || start === chunk.length) return;
    this.parts.push(chunk.subarray(start));
    this.partBytes += chunk.length - start;
    if (this.partBytes >= MAX_LINE_BYTES) this.fail('a line is longer than max_line_bytes');
  }

  /** Answers every request in flight with `reply` and takes no more: the helper is gone. */
  close(reply: HelperFailure): void {
    this.broken = true;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.resolve(reply);
    }
  }

  private line(line: string): void {
    if (line.trim() === '') return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return this.fail('a line is not JSON');
    }
    if (!isObject(message) || message.v !== PROTOCOL) return this.fail(`a message has no "v": ${PROTOCOL}`);
    if ('ok' in message && !('event' in message) && !('op' in message)) return this.answer(message);
    if ('event' in message && !('ok' in message) && !('op' in message)) {
      const { event, seq, data } = message;
      if (typeof event !== 'string' || !this.events.has(event)) return this.fail('an event that hello did not list');
      if (!Number.isInteger(seq) || !isObject(data)) return this.fail('an event without seq or data');
      if ((seq as number) <= this.lastSeq) return this.fail('an event whose seq does not increase');
      this.lastSeq = seq as number;
      this.options.onEvent?.({ event, seq: seq as number, data });
      return;
    }
    this.fail('a message that is neither an answer nor an event');
  }

  private answer(message: Record<string, unknown>): void {
    const id = message.id as number;
    const p = this.pending.get(id);
    if (!p) {
      if (this.abandoned.delete(id)) return;
      return this.fail('an answer to no request in flight');
    }
    let reply: Reply;
    if (message.ok === true && isObject(message.result)) {
      reply = isHelperResult(p.op, message.result) ? { ok: true, result: message.result }
        : localError('protocol_error', `the ${p.op} result does not fit ops.json`);
    } else if (message.ok === false && isObject(message.error) && typeof message.error.code === 'string') {
      reply = { ok: false, error: message.error as unknown as HelperError };
    } else return this.fail('an answer without result or error');
    clearTimeout(p.timer);
    this.pending.delete(id);
    this.timeouts.delete(p.op);
    p.resolve(reply);
  }

  private timedOut(id: number): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    this.abandoned.add(id);
    p.resolve(localError('helper_timeout', `${p.op} had no answer in time`));
    const count = (this.timeouts.get(p.op) ?? 0) + 1;
    this.timeouts.set(p.op, count);
    if (count >= STUCK_TIMEOUTS) return this.fail(`${p.op} timed out ${count} times in a row`);
    // The helper still answers the target once, as `cancelled` or with what it had; that late answer is dropped.
    if (p.op !== 'cancel') void this.request('cancel', { target: id });
  }

  private fail(reason: string): void {
    if (this.broken) return;
    this.close(localError('protocol_error', reason));
    this.options.onBroken(reason);
  }
}
