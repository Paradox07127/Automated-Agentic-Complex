// An avatar on the far end of the host link (src/main/renderer/link.ts), for the link tests: reads the Companion's lines,
// writes its own. On Windows it owns the named pipe the link dials, as efw does; elsewhere it connects to the Unix socket
// the link listens on.
import { connect, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { type C3Message, decodeLine } from '../src/common/c3.ts';

/** The C3 transport of this platform, which the link tests run over. */
export const LINK_TRANSPORT: 'unix' | 'pipe' = process.platform === 'win32' ? 'pipe' : 'unix';
let pipes = 0;

/** A test link's `path` and `transport`: a Unix socket under `dir`, or on Windows a pipe name of its own. */
export function linkEnd(dir: string): { path: string; transport: 'unix' | 'pipe' } {
  return LINK_TRANSPORT === 'unix' ? { path: join(dir, 'run/avatar.sock'), transport: 'unix' }
    : { path: `\\\\.\\pipe\\fake-avatar-${process.pid}-${++pipes}`, transport: 'pipe' };
}

export class FakeAvatar {
  readonly got: C3Message[] = [];
  /** Each line as it came, without its newline. */
  readonly raw: string[] = [];
  /** Called with each message once `got` has it. */
  onReceive: ((m: C3Message) => void) | null = null;
  private buffer = '';
  private conn: Socket | null = null;
  private server: Server | null = null;
  /** Lines sent before the link dialed in. */
  private queued: string[] = [];
  private closed = false;
  /** Answers `get_actions` and `play_action` and acks every line with a `req`. */
  replies: boolean;
  constructor(path: string, replies = false) {
    this.replies = replies;
    if (LINK_TRANSPORT === 'unix') {
      this.wire(connect(path));
      return;
    }
    // One connection, as efw takes; the next FakeAvatar on this path waits for the link's next dial.
    const server = createServer((socket) => {
      server.close();
      if (this.closed) return void socket.destroy();
      this.wire(socket);
      for (const line of this.queued.splice(0)) socket.write(line);
    });
    server.listen(path);
    this.server = server;
  }
  /** The connection; a pipe's once the link dialed in. */
  get socket(): Socket {
    if (this.conn === null) throw new Error('the link has not dialed in');
    return this.conn;
  }
  private wire(socket: Socket): void {
    this.conn = socket;
    // The link closes a replaced or misbehaving connection.
    socket.on('error', () => {});
    socket.on('data', (d) => {
      this.buffer += d.toString();
      let nl: number;
      while ((nl = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, nl);
        this.buffer = this.buffer.slice(nl + 1);
        this.raw.push(line);
        const m = decodeLine(line);
        if (m) this.onMessage(m);
      }
    });
  }
  private onMessage(m: C3Message): void {
    this.got.push(m);
    this.onReceive?.(m);
    if (!this.replies) return;
    if (m.type === 'get_actions') {
      this.send({ type: 'actions', character: 'aster', switches: { wave: true, walk: true },
        actions: [{ id: 'wave', name: '挥手', section: 'react', duration: 2, trigger: '点击', required_reason: null, missing: null },
          { id: 'walk', name: '走', section: 'move', duration: null, trigger: '自动', required_reason: '移动', missing: null,
            default_enabled: false, media: { bgm: false, face: true, camera: false } }] });
    }
    if (m.type === 'play_action') {
      this.send(m.id === 'wave' ? { type: 'action_played', play_id: m.play_id, id: m.id, phase: 'started', reason: null }
        : { type: 'action_played', play_id: m.play_id, id: m.id, phase: 'rejected', reason: 'not_playable' });
    }
    if (typeof m.req === 'number') this.send({ type: 'ack', req: m.req, ok: true });
  }
  send(m: Record<string, unknown>): void {
    const line = `${JSON.stringify({ ...m, v: 1 })}\n`;
    if (this.conn !== null) this.conn.write(line);
    else this.queued.push(line);
  }
  /** Ends the connection, or the wait for one. */
  close(): void {
    this.closed = true;
    this.conn?.destroy();
    this.server?.close();
  }
  last(type: string): C3Message | undefined { return this.got.filter((m) => m.type === type).at(-1); }
  types(): string[] { return this.got.map((m) => m.type); }
}
