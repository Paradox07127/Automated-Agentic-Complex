// C6 over HTTP: `/health` by port, and the token routes and event streams with ui-runtime.json's ui_token.
import { readFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { buffer, json as jsonBody } from 'node:stream/consumers';
import { Backoff, type Health, parseHealth } from '../../common/agentd.ts';
import { type AgentdApi, type AgentdState, decodeRuntime, decodeState, feedStreamEdge, type SSEEvent, SSEParser } from '../../common/c6.ts';
import { parseJson } from '../../common/json.ts';
import { sleep } from '../../common/sleep.ts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';

/** One `GET /health` probe: 1 s without a byte or 2 s in all is unreachable. */
export function health(port: number): Promise<Health> {
  return new Promise((resolve) => {
    const dead = () => resolve({ kind: 'unreachable' });
    const req = httpRequest({ host: '127.0.0.1', port, path: '/health', timeout: 1000, signal: AbortSignal.timeout(2000) },
      (res) => void jsonBody(res).then((body) => resolve(parseHealth(body)), dead));
    req.on('timeout', () => req.destroy());
    req.on('error', dead);
    req.end();
  });
}

/** Seconds without a byte before a request fails (C6 names no timeout of its own). */
const REQUEST_IDLE_TIMEOUT = 60;

export interface Reply {
  status: number;
  body: Buffer;
}

/** `/feed` answered with `status` instead of 200. */
export class FeedStatusError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

/** agentd never got the request: the runtime file could not be read, or the connection failed before it opened. Any other
 *  error of `request` leaves open whether agentd took it. */
export class NotSentError extends Error {}

/** agentd took the connection but sent no byte for the idle timeout: it runs, its answer is late. */
export class TimedOutError extends Error {}

/** `body`'s lines without their `\n` or `\r\n`, the last one also when it ends without. */
async function* linesOf(body: IncomingMessage): AsyncGenerator<string> {
  let pending: Buffer[] = [];
  const line = () => {
    const text = Buffer.concat(pending).toString('utf8');
    pending = [];
    return text.endsWith('\r') ? text.slice(0, -1) : text;
  };
  for await (const chunk of body as AsyncIterable<Buffer>) {
    let start = 0;
    for (let i = chunk.indexOf(0x0a); i >= 0; i = chunk.indexOf(0x0a, start)) {
      pending.push(chunk.subarray(start, i));
      start = i + 1;
      yield line();
    }
    if (start < chunk.length) pending.push(chunk.subarray(start));
  }
  if (pending.length > 0) yield line();
}

/** With `onLine`, a 200 reply's body goes to `onLine` line by line as it comes and is not returned; a throw of `onLine` ends
 *  the request with that error. */
function send(url: URL, method: string, headers: Record<string, string>, idleTimeout: number, body?: Buffer,
  onLine?: (line: string) => void): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let opened = false;
    const read = async (res: IncomingMessage): Promise<Reply> => {
      const status = res.statusCode!;
      if (onLine === undefined || status !== 200) return { status, body: await buffer(res) };
      for await (const line of linesOf(res)) onLine(line);
      return { status, body: Buffer.alloc(0) };
    };
    const req = httpRequest(url, { method, headers, timeout: idleTimeout * 1000 }, (res) => void read(res).then(resolve, reject));
    req.on('socket', (socket) => {
      if (socket.connecting) socket.once('connect', () => { opened = true; });
      else opened = true;
    });
    req.on('timeout', () => req.destroy(new TimedOutError(`agentd ${method} ${url.pathname}: timed out after ${idleTimeout} s without a byte`)));
    req.on('error', (e) => reject(opened ? e : new NotSentError(e.message, { cause: e })));
    req.end(body);
  });
}

/** ui-runtime.json's `base_url` as the origin every request goes to: http on 127.0.0.1 or [::1] with a port, and nothing
 *  else, so the token never leaves this machine's agentd. */
function loopbackOrigin(baseUrl: string): string {
  let url: URL | null = null;
  try {
    url = new URL(baseUrl);
  } catch { /* refused below */ }
  if (url === null || url.protocol !== 'http:' || (url.hostname !== '127.0.0.1' && url.hostname !== '[::1]') || url.port === ''
    || url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    throw new Error('ui-runtime.json: base_url is not http on 127.0.0.1 or [::1] with a port');
  }
  return url.origin;
}

export class AgentdClient implements AgentdApi {
  readonly runtimePath: string;
  private readonly idleTimeout: number;

  /** `runtimePath`: `<agentd_state_dir>/ui-runtime.json`; `idleTimeout` in seconds, tests shorten it. */
  constructor(runtimePath: string, idleTimeout = REQUEST_IDLE_TIMEOUT) {
    this.runtimePath = runtimePath;
    this.idleTimeout = idleTimeout;
  }

  /** agentd writes a fresh ui_token on every start, so the file is read for each request. */
  private target(path: string): { url: URL; auth: string } {
    try {
      const runtime = decodeRuntime(JSON.parse(readFileSync(this.runtimePath, 'utf8')));
      return { url: new URL(loopbackOrigin(runtime.baseUrl) + path), auth: `Bearer ${runtime.uiToken}` };
    } catch (e) {
      throw new NotSentError(errorText(e), { cause: e });
    }
  }

  /** `path` includes the query; `json` undefined sends no body; `extra` headers go with both sends. A non-2xx reply is
   *  returned; throws only when the runtime file cannot be read, agentd cannot be reached or sends nothing for
   *  `idleTimeout`, with a `NotSentError` when agentd never got it. A 401, an agentd that has just restarted, is sent once
   *  more. `onLine` is send()'s. */
  async request(method: string, path: string, json?: unknown, extra: Record<string, string> = {}, idleTimeout = this.idleTimeout,
    onLine?: (line: string) => void): Promise<Reply> {
    const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
    // Node adds no Content-Length to a DELETE body by itself.
    const headers = { ...extra, ...(body !== undefined && { 'Content-Type': 'application/json', 'Content-Length': String(body.length) }) };
    const attempt = () => {
      const { url, auth } = this.target(path);
      return send(url, method, { ...headers, Authorization: auth }, idleTimeout, body, onLine);
    };
    const reply = await attempt();
    return reply.status === 401 ? attempt() : reply;
  }

  async text(method: string, path: string, json?: unknown, extra?: Record<string, string>): Promise<{ status: number; body: string }> {
    const reply = await this.request(method, path, json, extra);
    return { status: reply.status, body: reply.body.toString('utf8') };
  }

  async json(method: string, path: string, json?: unknown, extra?: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> | null }> {
    const reply = await this.request(method, path, json, extra);
    return { status: reply.status, body: asObject(parseJson(reply.body.toString('utf8'))) };
  }

  /** POSTs `json` and gives `onLine` each object line of a 200 `application/x-ndjson` reply as it comes (a line that is not JSON
   *  fails the call); resolves with a null body once that reply ends, else as `json` does. `idleTimeout` in seconds. */
  async ndjson(path: string, json: unknown, onLine: (line: Record<string, unknown>) => void, idleTimeout = this.idleTimeout):
    Promise<{ status: number; body: Record<string, unknown> | null }> {
    const reply = await this.request('POST', path, json, {}, idleTimeout, (text) => {
      const parsed = text.trim() === '' ? null : asObject(JSON.parse(text));
      if (parsed !== null) onLine(parsed);
    });
    return { status: reply.status, body: asObject(parseJson(reply.body.toString('utf8'))) };
  }

  /** A WebSocket of `path`, still connecting, with a freshly read token; throws `NotSentError` when the runtime file cannot be read. */
  socket(path: string): WebSocket {
    const { url, auth } = this.target(path);
    url.protocol = 'ws:';
    // Node's own option; the DOM type has none.
    return new WebSocket(url, { headers: { Authorization: auth } } as unknown as string[]);
  }

  async state(): Promise<AgentdState> {
    const reply = await this.request('GET', '/state');
    if (reply.status !== 200) throw new Error(`/state: HTTP ${reply.status}`);
    return decodeState(JSON.parse(reply.body.toString('utf8')));
  }

  /** One event-stream connection, sending `lastEventId` as `Last-Event-ID`; rejects with `FeedStatusError` on another
   *  status than 200, and resolves when the connection ends. */
  stream(path: string, lastEventId: string | undefined, signal: AbortSignal, onEvent: (e: SSEEvent) => void,
    onOpen: () => void = () => {}): Promise<void> {
    const { url, auth } = this.target(path);
    const headers: Record<string, string> = { Authorization: auth, Accept: 'text/event-stream' };
    if (lastEventId !== undefined) headers['Last-Event-ID'] = lastEventId;
    return new Promise((resolve, reject) => {
      // agentd sends a heartbeat every 10 s, so `idleTimeout` without a byte means it hangs.
      const req = httpRequest(url, { method: 'GET', headers, signal, timeout: this.idleTimeout * 1000 }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new FeedStatusError(res.statusCode ?? 0));
          return;
        }
        onOpen();
        void (async () => {
          const parser = new SSEParser();
          for await (const line of linesOf(res)) {
            const event = parser.feed(line);
            if (signal.aborted) return;
            if (event) onEvent(event);
          }
        })().then(resolve, reject);
      });
      req.on('timeout', () => req.destroy(new Error(`agentd GET ${url.pathname}: no byte for ${this.idleTimeout} s`)));
      req.on('error', reject);
      req.end();
    });
  }
}

/** Follows an agentd event stream (`GET /feed` by default) and reconnects after each end or failure, waiting
 *  `retryDelay(n)` ms after the n-th failure in a row (a connection that opened counts from zero again). */
export class FeedClient {
  private readonly client: AgentdClient;
  private readonly path: string;
  private readonly log: (line: string) => void;
  private readonly retryDelay: (failures: number) => number;
  private abort: AbortController | undefined;

  /** `log` gets why a stream ended (a failure or `onEvent`'s throw), each reason once until a connection opens again. */
  constructor(runtimePath: string, path = '/feed', log: (line: string) => void = (line) => console.error(line),
    retryDelay = (n: number) => Backoff.delay(n) * 1000) {
    this.client = new AgentdClient(runtimePath);
    this.path = path;
    this.log = log;
    this.retryDelay = retryDelay;
  }

  /** Each (re)connect sends `lastEventID()` as `Last-Event-ID`, or the last id this client saw when it gives undefined;
   *  `onEvent` also gets the id to resume after. `onOpen` runs as a connection opens; `onEnd` as one ends or fails (with
   *  the error, else undefined) while still started, and false from it stops following. */
  start(onEvent: (e: SSEEvent, cursor: string | undefined) => void,
    lastEventID: () => string | undefined | Promise<string | undefined> = () => undefined,
    { onOpen = () => {}, onEnd = () => true }: { onOpen?: () => void; onEnd?: (error: unknown) => boolean } = {}): void {
    this.stop();
    const abort = new AbortController();
    this.abort = abort;
    void (async () => {
      let lastId: string | undefined;
      let failures = 0;
      let logged: string | undefined;
      while (!abort.signal.aborted) {
        let error: unknown;
        try {
          const resume = (await lastEventID()) ?? lastId;
          lastId = resume;
          await this.client.stream(this.path, resume, abort.signal, (event) => {
            if (event.id !== undefined) lastId = event.id;
            const edge = feedStreamEdge(event, resume !== undefined);
            if (edge !== undefined) lastId = edge;
            onEvent(event, lastId);
          }, () => { failures = 0; logged = undefined; onOpen(); });
        } catch (e) {
          // Reconnects below.
          error = e;
          const reason = errorText(e);
          if (!abort.signal.aborted && reason !== logged) this.log(`feed ${this.path}: ${reason}`);
          logged = reason;
        }
        if (abort.signal.aborted || !onEnd(error)) break;
        failures += 1;
        await sleep(this.retryDelay(failures), abort.signal);
      }
    })();
  }

  stop(): void {
    this.abort?.abort();
    this.abort = undefined;
  }
}
