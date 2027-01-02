// The main process's half of C12 (protocol/C12-platform-helper): NDJSON requests to the platform helper, their answers and
// timeouts, and the helper's events.
import spec from '../../../../../protocol/C12-platform-helper/ops.json' with { type: 'json' };
import { isObject, parseJson } from '../../common/json.ts';
import { schemaProblem, type Shape } from '../../common/schema-check.ts';
import { LineReader } from '../line-reader.ts';
import type { HelperAnswer, HelperError, HelperFailure } from '../../common/push-to-talk.ts';
import type { HelperOp } from '../../common/ops.generated.ts';

export const PROTOCOL = spec.protocol;
/** The ops a helper of `platform` must list in its `hello`: not one that a Mac before its `macos_since` leaves out. */
export const opsOf = (platform: unknown): string[] =>
  Object.entries(spec.ops).filter(([, op]) => (op.platforms as unknown[]).includes(platform) && !(platform === 'macos' && 'macos_since' in op)).map(([name]) => name);
export const MAX_LINE_BYTES = spec.max_line_bytes;
const TYPES: Record<string, Shape> = spec.types;

export interface HelperEvent { event: string; data: Record<string, unknown> }

/** The main process's own errors, which never come from the helper. */
export function localError(code: 'helper_exited' | 'helper_timeout' | 'protocol_error', message: string): HelperFailure {
  return { ok: false, error: { code, message } };
}

/** An answer as it came, before its op's type is known. */
type Reply = { ok: true; result: Record<string, unknown> } | HelperFailure;

/** The same op this many times in a row without an answer in time: the helper is stuck. */
const STUCK_TIMEOUTS = 3;
/** The helper runs the requests of each of these one after the other (main.cpp `in_order`, Ops.swift `queue`), so a request's
 *  time starts when the one before it is over: the wait behind a slow app is not the helper's silence. */
const QUEUED: ReadonlySet<HelperOp> = new Set<HelperOp>(['workspace.watch', 'presence.watch', 'input.watch', 'input.actions', 'ax.watch']);

export interface ConnectionOptions {
  write: (line: string) => void;
  /** An illegal message, or a stuck helper with the `op` it does not answer; the connection is dead after it. */
  onBroken: (reason: string, op?: HelperOp) => void;
  log?: (line: string) => void;
  /** The helper failed at `op` through an error of its own, or answered against the protocol. */
  onFault?: (op: HelperOp, error: string) => void;
  onEvent?: (event: HelperEvent) => void;
  /** Multiplies every timeout but hello's; tests shorten them. A loaded machine can take longer than a shortened hello to start a process. */
  timeScale?: number;
}

/** One helper process's session: ids, answers, timeouts and events. */
export class HelperConnection {
  private readonly options: ConnectionOptions;
  private lastId = 0;
  private lastInput = 0;
  private readonly pending = new Map<number, { op: HelperOp; resolve: (r: Reply) => void; timer?: ReturnType<typeof setTimeout> }>();
  /** The names of ignored events already logged. */
  private readonly ignored = new Set<unknown>();
  private readonly timeouts = new Map<string, number>();
  private readonly reader = new LineReader(MAX_LINE_BYTES - 1, (line) => this.line(line), () => this.fail('a line is longer than max_line_bytes'));
  private broken = false;

  constructor(options: ConnectionOptions) {
    this.options = options;
  }

  /** `signal`'s abort sends `cancel` for this request; the request still settles with the helper's own answer to it.
   *  One that has aborted already sends nothing. */
  request<K extends HelperOp>(op: K, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<HelperAnswer<K>> {
    if (this.broken) return Promise.resolve(localError('helper_exited', 'the helper is not running'));
    if (signal?.aborted) return Promise.resolve({ ok: false, error: { code: 'cancelled', message: 'cancelled before it was sent' } });
    const id = ++this.lastId;
    const line = `${JSON.stringify({ v: PROTOCOL, id, op, params })}\n`;
    // The helper ends itself on a longer line, so the request goes no further than here.
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
      return Promise.resolve({ ok: false, error: { code: 'bad_request', message: 'the request is longer than max_line_bytes' } });
    }
    // answer() lets through only a result that fits op's.
    return new Promise<Reply>((resolve) => {
      const cancel = () => void this.request('cancel', { target: id });
      signal?.addEventListener('abort', cancel, { once: true });
      const waits = QUEUED.has(op) && [...this.pending.values()].some((p) => p.op === op);
      this.pending.set(id, { op, resolve: (r) => {
        signal?.removeEventListener('abort', cancel);
        resolve(r);
      } });
      if (!waits) this.startTimer(id, op);
      this.options.write(line);
    }) as Promise<HelperAnswer<K>>;
  }

  private startTimer(id: number, op: HelperOp): void {
    this.pending.get(id)!.timer = setTimeout(() => this.timedOut(id), spec.ops[op].timeout_ms * (op === 'hello' ? 1 : this.options.timeScale ?? 1));
  }

  /** Takes a request that is over out of `pending`, and starts the time of the one that waited behind it. */
  private over(id: number, { op }: { op: HelperOp }): void {
    this.pending.delete(id);
    const next = QUEUED.has(op) && [...this.pending].find(([, p]) => p.op === op);
    if (next && next[1].timer === undefined) this.startTimer(next[0], op);
  }

  /** stdout bytes as they come. */
  feed(chunk: Buffer): void {
    this.reader.push(chunk);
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
    if (this.broken) return;
    const message = parseJson(line);
    if (!isObject(message) || message.v !== PROTOCOL) return this.fail(`a message has no "v": ${PROTOCOL}`);
    if ('ok' in message) return this.answer(message);
    if ('event' in message) {
      const { event, data, seq } = message;
      // The helper numbers its ordered stream per connection. Two real presses can share a clock tick.
      if (event === 'input.activity') {
        if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= this.lastInput) return;
        this.lastInput = seq;
      }
      if (typeof event === 'string' && Object.hasOwn(spec.events, event) && isObject(data)) this.options.onEvent?.({ event, data });
      else if (!this.ignored.has(event)) {
        this.ignored.add(event);
        this.options.log?.(`helper event ignored name=${JSON.stringify(event)}`);
      }
      return;
    }
    this.fail('a message that is neither an answer nor an event');
  }

  private answer(message: Record<string, unknown>): void {
    const id = message.id as number;
    const p = this.pending.get(id);
    // The late answer to a request that timed out.
    if (!p) return;
    let reply: Reply;
    if (message.ok === true && isObject(message.result)) {
      const problem = schemaProblem(spec.ops[p.op].result, message.result, TYPES);
      reply = problem === null ? { ok: true, result: message.result }
        : localError('protocol_error', `the ${p.op} result does not fit ops.json: ${problem}`);
    } else if (message.ok === false && isObject(message.error) && typeof message.error.code === 'string') {
      reply = { ok: false, error: message.error as unknown as HelperError };
    } else reply = localError('protocol_error', `the ${p.op} answer has no result or error`);
    clearTimeout(p.timer);
    this.over(id, p);
    this.timeouts.delete(p.op);
    p.resolve(reply);
    // `retryable`: another program was in the way.
    if (!reply.ok && (reply.error.code === 'protocol_error' || reply.error.code === 'internal' && !reply.error.retryable)) this.options.onFault?.(p.op, reply.error.message);
  }

  private timedOut(id: number): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.over(id, p);
    p.resolve(localError('helper_timeout', `${p.op} had no answer in time`));
    const count = (this.timeouts.get(p.op) ?? 0) + 1;
    this.timeouts.set(p.op, count);
    if (count >= STUCK_TIMEOUTS) return this.fail(`${p.op} timed out ${count} times in a row`, p.op);
    if (p.op !== 'cancel') void this.request('cancel', { target: id });
  }

  private fail(reason: string, op?: HelperOp): void {
    if (this.broken) return;
    this.close(localError('protocol_error', reason));
    this.options.onBroken(reason, op);
  }
}
