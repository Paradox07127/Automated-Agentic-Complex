// The MMD playlist player: one `play_action` at a time, following the `action_played` of its own play ids.
import type { MotionPlaylist } from '../../../../web/src/bridge/protocol.ts';

type PlaylistState = { kind: 'idle' } | { kind: 'playing'; index: number; playId: string };

interface PlaylistPorts {
  /** Sends `play_action`; the play id, or null when nothing was sent. */
  send(id: string, speed: MotionPlaylist['speed'], loop: boolean): string | null;
  stop(playId: string): void;
}

export class PlaylistPlayer {
  private _state: PlaylistState = { kind: 'idle' };
  private config: MotionPlaylist = { items: [], loop: 'off', speed: 1 };
  /** The item the last show stopped at; null after one that ended by itself. */
  private stoppedAt: string | null = null;
  /** The items a shuffled round has played, the one playing included. */
  private danced = new Set<string>();
  private readonly ports: PlaylistPorts;

  constructor(ports: PlaylistPorts) {
    this.ports = ports;
  }

  get state(): PlaylistState { return this._state; }

  /** The item to go on from; null while a show plays. */
  get resume(): string | null { return this._state.kind === 'playing' ? null : this.stoppedAt; }

  /** From `index`; null is the first item, or any when shuffled. */
  start(config: MotionPlaylist, index: number | null): void {
    this.config = config;
    this.danced.clear();
    this.play(index ?? (config.loop === 'shuffle' ? this.pick() : 0));
  }

  /** `start` from the item the last show stopped at; a shuffled round keeps what it has played. */
  goOn(config: MotionPlaylist, index: number): void {
    this.config = config;
    this.play(index);
  }

  stop(): void {
    if (this._state.kind === 'playing') this.ports.stop(this._state.playId);
    this.end();
  }

  received(playId: string, phase: string): void {
    const s = this._state;
    if (s.kind !== 'playing' || s.playId !== playId) return;
    if (phase === 'completed') {
      const { loop, items } = this.config;
      // Past the last one play() ends the list.
      this.play(loop === 'one' ? s.index : loop === 'all' ? (s.index + 1) % items.length : loop === 'shuffle' ? this.pick(s.index) : s.index + 1);
    } else if (phase === 'rejected' || phase === 'interrupted') {
      // Any interruption, including a behavior taking the body, ends the list.
      this.end();
    }
  }

  characterChanged(): void {
    this.end();
  }

  /** The item playing now and its index in `saved`; the index is null when a single slot plays an action `saved` lacks. */
  position(saved: string[]): { index: number | null; id: string } | null {
    const s = this._state;
    if (s.kind !== 'playing') return null;
    const id = this.config.items[s.index]!;
    if (this.config.items.length === saved.length && this.config.items.every((x, i) => x === saved[i])) return { index: s.index, id };
    const at = saved.indexOf(id);
    return { index: at < 0 ? null : at, id };
  }

  private end(): void {
    if (this._state.kind === 'playing') this.stoppedAt = this.config.items[this._state.index]!;
    this._state = { kind: 'idle' };
  }

  /** Any item the round has not played; after its last one a new round starts, not with `last`. */
  private pick(last?: number): number {
    const { items } = this.config;
    let left = [...items.keys()].filter((i) => !this.danced.has(items[i]!));
    if (left.length === 0) {
      this.danced.clear();
      left = [...items.keys()].filter((i) => i !== last || items.length === 1);
    }
    return left[Math.floor(Math.random() * left.length)]!;
  }

  private play(index: number): void {
    const id = this.config.items[index];
    this.stoppedAt = id ?? null;
    if (id !== undefined) this.danced.add(id);
    const playId = id === undefined ? null
      : this.ports.send(id, this.config.speed, this.config.loop === 'one');
    this._state = playId === null ? { kind: 'idle' } : { kind: 'playing', index, playId };
  }
}
