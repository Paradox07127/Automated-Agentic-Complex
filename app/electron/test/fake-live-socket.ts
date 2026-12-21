/** agentd's end of GET /mocap/live/stream, by hand: `said` is what the shell sent, `say` what agentd sends. */
export class FakeLiveSocket extends EventTarget {
  readyState: number = WebSocket.CONNECTING;
  readonly said: (string | Buffer)[] = [];
  open(): void {
    this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }
  send(data: string | Buffer): void { this.said.push(data); }
  say(body: object): void { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(body) })); }
  close(): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(new Event('close'));
  }
}
