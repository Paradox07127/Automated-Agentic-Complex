// The MMD playlist player: one `play_action` at a time, following the `action_played` of its own play ids.
import type { Playlist } from './character.ts';

type PlaylistState = { kind: 'idle' } | { kind: 'playing'; index: number; playId: string };

interface PlaylistPorts {
  /** Sends `play_action`; the play id, or null when nothing was sent. */
  send(id: string, speed: number, loop: boolean): string | null;
  stop(playId: string): void;
  /** The avatar lists `action_loop`. */
  supportsLoop(): boolean;
}

export class PlaylistPlayer {
  private _state: PlaylistState = { kind: 'idle' };
  private config: Playlist = { items: [], loop: 'off', speed: 1 };
  private readonly ports: PlaylistPorts;

  constructor(ports: PlaylistPorts) {
    this.ports = ports;
  }

  get state(): PlaylistState { return this._state; }

  start(config: Playlist, index: number): void {
    this.config = config;
    this.play(index);
  }

  stop(): void {
    if (this._state.kind === 'playing' && this.ports.supportsLoop()) this.ports.stop(this._state.playId);
    this._state = { kind: 'idle' };
  }

  received(playId: string, phase: string): void {
    const s = this._state;
    if (s.kind !== 'playing' || s.playId !== playId) return;
    if (phase === 'completed') {
      const { loop, items } = this.config;
      // Past the last one play() ends the list.
      this.play(loop === 'one' ? s.index : loop === 'all' ? (s.index + 1) % items.length : s.index + 1);
    } else if (phase === 'rejected' || phase === 'interrupted') {
      // Any interruption, including a behavior taking the body, ends the list.
      this._state = { kind: 'idle' };
    }
  }

  characterChanged(): void {
    this._state = { kind: 'idle' };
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

  private play(index: number): void {
    const id = this.config.items[index];
    const playId = id === undefined ? null
      : this.ports.send(id, this.config.speed, this.config.loop === 'one' && this.ports.supportsLoop());
    this._state = playId === null ? { kind: 'idle' } : { kind: 'playing', index, playId };
  }
}
