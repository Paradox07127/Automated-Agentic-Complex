// C6 over HTTP: `/health` by port, token routes with ui-runtime.json's ui_token, and `GET /feed`
// followed across disconnects.
import { readFileSync, statSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { Backoff, type Health, parseHealth } from '../../common/agentd.ts';
import { type AgentdApi, type AgentdState, decodeRuntime, decodeState, feedStreamEdge, type Runtime, type SSEEvent, SSEParser } from '../../common/c6.ts';
import { asObject } from '../../common/json.ts';
import { sleep } from '../../common/sleep.ts';

/** One `GET /health` probe: 1 s without a byte or 2 s in all is unreachable. */
export function health(port: number): Promise<Health> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (h: Health) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.destroy();
      resolve(h);
    };
    const timer = setTimeout(() => finish({ kind: 'unreachable' }), 2000);
    const req = httpRequest({ host: '127.0.0.1', port, path: '/health', timeout: 1000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        try {
          finish(parseHealth(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
        } catch {
          finish({ kind: 'unreachable' });
        }
      });
      res.on('error', () => finish({ kind: 'unreachable' }));
    });
    req.on('timeout', () => finish({ kind: 'unreachable' }));
    req.on('error', () => finish({ kind: 'unreachable' }));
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

function send(url: URL, method: string, headers: Record<string, string>, idleTimeout: number, body?: Buffer): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let opened = false;
    const req = httpRequest(url, { method, headers, timeout: idleTimeout * 1000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('socket', (socket) => {
      if (socket.connecting) socket.once('connect', () => { opened = true; });
      else opened = true;
    });
    req.on('timeout', () => req.destroy(new Error(`agentd ${method} ${url.pathname}: timed out after ${idleTimeout} s without a byte`)));
    req.on('error', (e) => reject(opened ? e : new NotSentError(e.message, { cause: e })));
    req.end(body);
  });
}

/** `send`, except that a 200 reply's body goes to `onLine` line by line as it comes and is not returned. A throw of `onLine`
 *  ends the request with that error. */
function sendLines(url: URL, method: string, headers: Record<string, string>, idleTimeout: number, body: Buffer | undefined,
  onLine: (line: string) => void): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let opened = false;
    const req = httpRequest(url, { method, headers, timeout: idleTimeout * 1000 }, (res) => {
      const chunks: Buffer[] = [];
      const streamed = res.statusCode === 200;
      const emit = (line: Buffer): boolean => {
        try {
          // TextDecoder drops a leading BOM, which JSON.parse refuses.
          onLine(new TextDecoder().decode(line.at(-1) === 0x0d ? line.subarray(0, -1) : line));
          return true;
        } catch (e) {
          reject(e);
          req.destroy();
          return false;
        }
      };
      res.on('data', (chunk: Buffer) => {
        if (!streamed) {
          chunks.push(chunk);
          return;
        }
        let start = 0;
        for (let i = chunk.indexOf(0x0a); i >= 0; i = chunk.indexOf(0x0a, start)) {
          chunks.push(chunk.subarray(start, i));
          const line = Buffer.concat(chunks);
          chunks.length = 0;
          start = i + 1;
          if (!emit(line)) return;
        }
        if (start < chunk.length) chunks.push(chunk.subarray(start));
      });
      res.on('end', () => {
        if (!streamed) resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) });
        else if (chunks.length === 0 || emit(Buffer.concat(chunks))) resolve({ status: 200, body: Buffer.alloc(0) });
      });
      res.on('error', reject);
    });
    req.on('socket', (socket) => {
      if (socket.connecting) socket.once('connect', () => { opened = true; });
      else opened = true;
    });
    req.on('timeout', () => req.destroy(new Error(`agentd ${method} ${url.pathname}: timed out after ${idleTimeout} s without a byte`)));
    req.on('error', (e) => reject(opened ? e : new NotSentError(e.message, { cause: e })));
    req.end(body);
  });
}

/** A reply body as `json` reads it: the JSON object, else null. */
function objectOf(body: Buffer): Record<string, unknown> | null {
  try {
    // TextDecoder drops a leading BOM, which JSON.parse refuses.
    return asObject(JSON.parse(new TextDecoder().decode(body)));
  } catch {
    return null;
  }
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
  private cached: { stamp: string; runtime: Runtime } | undefined;

  /** `runtimePath`: `<agentd_state_dir>/ui-runtime.json`; `idleTimeout` in seconds, tests shorten it. */
  constructor(runtimePath: string, idleTimeout = REQUEST_IDLE_TIMEOUT) {
    this.runtimePath = runtimePath;
    this.idleTimeout = idleTimeout;
  }

  /** agentd writes a fresh ui_token on every start; the file is read again whenever its inode, mtime or size changes.
   *  `baseUrl` is the checked origin. */
  runtime(fresh = false): Runtime {
    let stamp: string | undefined;
    try {
      const st = statSync(this.runtimePath, { bigint: true });
      stamp = `${st.ino}:${st.mtimeNs}:${st.size}`;
    } catch { /* read below, which throws */ }
    if (!fresh && stamp !== undefined && this.cached?.stamp === stamp) return this.cached.runtime;
    const decoded = decodeRuntime(JSON.parse(readFileSync(this.runtimePath, 'utf8')));
    const runtime = { baseUrl: loopbackOrigin(decoded.baseUrl), uiToken: decoded.uiToken };
    this.cached = stamp === undefined ? undefined : { stamp, runtime };
    return runtime;
  }

  private target(path: string, fresh: boolean): { url: URL; auth: string } {
    try {
      const runtime = this.runtime(fresh);
      return { url: new URL(runtime.baseUrl + path), auth: `Bearer ${runtime.uiToken}` };
    } catch (e) {
      throw new NotSentError(e instanceof Error ? e.message : String(e), { cause: e });
    }
  }

  /** `path` includes the query; `json` undefined sends no body; `extra` headers go with both sends. A non-2xx reply is
   *  returned; throws only when the runtime file cannot be read, agentd cannot be reached or sends nothing for
   *  `idleTimeout`, with a `NotSentError` when agentd never got it. A 401 reads the runtime file again and sends once more. */
  async request(method: string, path: string, json?: unknown, extra: Record<string, string> = {}): Promise<Reply> {
    const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
    const headers = (auth: string): Record<string, string> =>
      // Node adds no Content-Length to a DELETE body by itself.
      ({ ...extra, Authorization: auth, ...(body !== undefined && { 'Content-Type': 'application/json', 'Content-Length': String(body.length) }) });
    const first = this.target(path, false);
    const reply = await send(first.url, method, headers(first.auth), this.idleTimeout, body);
    if (reply.status !== 401) return reply;
    const retry = this.target(path, true);
    return send(retry.url, method, headers(retry.auth), this.idleTimeout, body);
  }

  async text(method: string, path: string, json?: unknown, extra?: Record<string, string>): Promise<{ status: number; body: string }> {
    const reply = await this.request(method, path, json, extra);
    return { status: reply.status, body: reply.body.toString('utf8') };
  }

  async json(method: string, path: string, json?: unknown, extra?: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> | null }> {
    const reply = await this.request(method, path, json, extra);
    let body: unknown = null;
    try {
      // TextDecoder drops a leading BOM, which JSON.parse refuses.
      body = JSON.parse(new TextDecoder().decode(reply.body));
    } catch { /* not JSON: null */ }
    return { status: reply.status, body: asObject(body) };
  }

  /** POSTs `json` and gives `onLine` each object line of a 200 `application/x-ndjson` reply as it comes (a line that is not JSON
   *  fails the call); resolves with a null body once that reply ends. Another status, the idle timeout, `NotSentError` and the
   *  one resend on 401 are `json`'s; `idleTimeout` in seconds is this request's own. */
  async ndjson(path: string, json: unknown, onLine: (line: Record<string, unknown>) => void, idleTimeout = this.idleTimeout):
    Promise<{ status: number; body: Record<string, unknown> | null }> {
    const body = Buffer.from(JSON.stringify(json));
    const headers = (auth: string): Record<string, string> =>
      ({ Authorization: auth, 'Content-Type': 'application/json', 'Content-Length': String(body.length) });
    const line = (text: string) => {
      if (text.trim() === '') return;
      const parsed = asObject(JSON.parse(text));
      if (parsed !== null) onLine(parsed);
    };
    const first = this.target(path, false);
    let reply = await sendLines(first.url, 'POST', headers(first.auth), idleTimeout, body, line);
    if (reply.status === 401) {
      const retry = this.target(path, true);
      reply = await sendLines(retry.url, 'POST', headers(retry.auth), idleTimeout, body, line);
    }
    return { status: reply.status, body: reply.status === 200 ? null : objectOf(reply.body) };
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
    const { url, auth } = this.target(path, true);
    const headers: Record<string, string> = { Authorization: auth, Accept: 'text/event-stream' };
    if (lastEventId !== undefined) headers['Last-Event-ID'] = lastEventId;
    return new Promise((resolve, reject) => {
      // agentd sends a heartbeat every 10 s, so `idleTimeout` without a byte means it hangs.
      const req = httpRequest(url, { method: 'GET', headers, signal, timeout: this.idleTimeout * 1000 }, (res: IncomingMessage) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new FeedStatusError(res.statusCode ?? 0));
          return;
        }
        onOpen();
        const parser = new SSEParser();
        let pending: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          let start = 0;
          for (let i = chunk.indexOf(0x0a); i >= 0; i = chunk.indexOf(0x0a, start)) {
            pending.push(chunk.subarray(start, i));
            let line = Buffer.concat(pending);
            pending = [];
            if (line.at(-1) === 0x0d) line = line.subarray(0, -1);
            start = i + 1;
            const event = parser.feed(line.toString('utf8'));
            try {
              if (event) onEvent(event);
            } catch (e) {
              // Inside the socket's listener a throw would be uncaught: it ends this stream instead.
              reject(e);
              req.destroy();
              return;
            }
          }
          if (start < chunk.length) pending.push(chunk.subarray(start));
        });
        res.on('end', () => resolve());
        res.on('error', reject);
        res.on('close', () => resolve());
      });
      req.on('timeout', () => req.destroy(new Error(`agentd GET ${url.pathname}: no byte for ${this.idleTimeout} s`)));
      req.on('error', reject);
      req.end();
    });
  }
}

/** Follows an agentd event stream (`GET /feed` by default) and reconnects after each end or failure, waiting
 *  `Backoff.delay` seconds of the consecutive failures (a connection that opened counts from zero again). */
export class FeedClient {
  private readonly client: AgentdClient;
  private readonly path: string;
  private readonly log: (line: string) => void;
  private abort: AbortController | undefined;

  /** `log` gets why a stream ended (a failure or `onEvent`'s throw), each reason once until a connection opens again. */
  constructor(runtimePath: string, path = '/feed', log: (line: string) => void = (line) => console.error(line)) {
    this.client = new AgentdClient(runtimePath);
    this.path = path;
    this.log = log;
  }

  /** Each (re)connect sends `lastEventID()` as `Last-Event-ID`, or the last id this client saw when it gives undefined. */
  start(onEvent: (e: SSEEvent) => void, lastEventID: () => string | undefined | Promise<string | undefined> = () => undefined): void {
    this.stop();
    const abort = new AbortController();
    this.abort = abort;
    void (async () => {
      let lastId: string | undefined;
      let failures = 0;
      let logged: string | undefined;
      while (!abort.signal.aborted) {
        try {
          const resume = (await lastEventID()) ?? lastId;
          await this.client.stream(this.path, resume, abort.signal, (event) => {
            if (event.id !== undefined) lastId = event.id;
            const edge = feedStreamEdge(event, resume !== undefined);
            if (edge !== undefined) lastId = edge;
            onEvent(event);
          }, () => { failures = 0; logged = undefined; });
        } catch (e) {
          // Reconnects below.
          const reason = e instanceof Error ? e.message : String(e);
          if (!abort.signal.aborted && reason !== logged) this.log(`feed ${this.path}: ${reason}`);
          logged = reason;
        }
        if (abort.signal.aborted) break;
        failures += 1;
        await sleep(Backoff.delay(failures) * 1000, abort.signal);
      }
    })();
  }

  stop(): void {
    this.abort?.abort();
    this.abort = undefined;
  }
}
