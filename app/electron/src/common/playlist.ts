// The desktop queue follows the dance by id across edits and the renderer's answers by play id.
import type { DanceLoop, DanceShelf, DancesPlayResult } from '../../../../protocol/ui-bridge/dances.mts';
import type { ActionPlayed } from './c3.ts';

interface PlaylistPorts {
  send(id: string, speed: number, loop: boolean): string | null;
  stop(playId: string): void;
  ahead(id: string): void;
  /** The user picked something of its own that waits to follow the play `playId`. */
  yields(playId: string): boolean;
  started(id: string): void;
  ended(): void;
}

interface Play {
  id: string;
  playId: string;
  started: boolean;
  repeating: boolean;
  time: number;
}

/** Seconds from either end within which a repeat's wrap is seen: progress comes every 0.25 s, at double speed at most. */
const WRAP_S = 1;

export class PlaylistPlayer {
  private readonly ports: PlaylistPorts;
  private songs = new Set<string>();
  /** Dances of this show that could not be made. */
  private lost = new Set<string>();
  private items: string[] = [];
  private loop: DanceLoop = 'off';
  private speed = 1;
  private play: Play | null = null;
  private stoppedAt: string | null = null;
  /** Where a dance removed during its play left a gap. */
  private gap = 0;
  private danced = new Set<string>();
  private shuffled: string | null = null;
  private priority: string[] = [];

  constructor(ports: PlaylistPorts) {
    this.ports = ports;
  }

  get current(): string | null { return this.play?.id ?? null; }
  get now(): string | null { return this.play?.started ? this.play.id : null; }
  get resume(): string | null { return this.play ? null : this.stoppedAt; }
  /** The dance after the place of one taken out during its play, leaving out `moved`; null at the end. */
  following(moved: string[]): string | null { return this.items.slice(this.gap).find((id) => !moved.includes(id)) ?? null; }

  start(shelf: DanceShelf, songs: Set<string>, start: string | undefined, resume: boolean): DancesPlayResult {
    const { queue, speed, loop } = shelf;
    const at = start === undefined ? 0 : queue.indexOf(start);
    const items = queue.filter((id) => songs.has(id));
    const first = start === undefined && loop === 'shuffle' ? items[Math.floor(Math.random() * items.length)]
      : queue.slice(at).find((id) => songs.has(id)) ?? (loop === 'all' || loop === 'shuffle' ? items[0] : undefined);
    if (at < 0 || first === undefined) return { ok: false, reason: 'empty' };
    this.songs = songs;
    this.lost.clear();
    this.items = items;
    this.speed = speed;
    if (!resume || this.loop !== loop) {
      this.danced.clear();
      this.priority = [];
    }
    this.loop = loop;
    return this.send(first) ? { ok: true } : { ok: false, reason: 'not_started' };
  }

  edit(shelf: DanceShelf, next?: string[], songs = this.songs): void {
    const id = this.current;
    if (id === null) return;
    const before = this.after, items = shelf.queue.filter((item) => songs.has(item) && !this.lost.has(item));
    if (!items.includes(id)) {
      const at = this.items.indexOf(id);
      const following = this.items.slice(at < 0 ? this.gap : at + 1).find((item) => items.includes(item));
      const put = next ? items.findIndex((item) => next.includes(item)) : -1;
      if (put >= 0) this.gap = put;
      else if (following) this.gap = items.indexOf(following);
      else {
        const previous = this.items.slice(0, at < 0 ? this.gap : at).findLast((item) => items.includes(item));
        this.gap = previous ? items.indexOf(previous) + 1 : 0;
      }
    }
    if (this.loop !== shelf.loop) {
      this.danced = new Set([id]);
      this.priority = [];
      this.shuffled = null;
    }
    this.songs = songs;
    this.items = items;
    this.loop = shelf.loop;
    if (this.loop === 'shuffle') {
      if (next) {
        const put = items.filter((item) => next.includes(item) && item !== id);
        for (const item of put) this.danced.delete(item);
        this.priority = [...put, ...this.priority.filter((item) => !put.includes(item))];
      }
      this.pick();
    }
    const after = this.after;
    if (this.now && after !== before && after && after !== id) this.ports.ahead(after);
  }

  setSpeed(speed: number): void { this.speed = speed; }

  /** The renderer repeats whole dances without a completion. The first progress of the next pass ends a released repeat. */
  progress(playId: string, time: number, duration: number): void {
    const p = this.play;
    if (!p?.repeating || p.playId !== playId) return;
    const wrapped = time < WRAP_S && p.time > duration - WRAP_S && time < p.time;
    p.time = time;
    if (!wrapped || (this.loop === 'one' && this.after === p.id)) return;
    this.ports.stop(playId);
    this.advance();
  }

  sought(): void { if (this.play) this.play.time = 0; }

  received({ play_id, phase, reason }: ActionPlayed): void {
    const p = this.play;
    if (!p || p.playId !== play_id) return;
    if (phase === 'started') {
      p.started = true;
      this.ports.started(p.id);
      const next = this.after;
      if (next && next !== p.id) this.ports.ahead(next);
    } else if (phase === 'completed') this.advance();
    else if (reason === 'dance_not_made') {
      this.lost.add(p.id);
      const at = this.items.indexOf(p.id);
      if (at >= 0) {
        this.gap = at;
        this.items = this.items.filter((id) => id !== p.id);
      }
      if (this.loop === 'shuffle') this.pick();
      this.advance();
    }
    else this.end();
  }

  stop(): void {
    const p = this.play;
    this.end();
    if (p) this.ports.stop(p.playId);
  }

  end(): void {
    if (!this.play) return;
    this.stoppedAt = this.play.id;
    this.play = null;
    this.ports.ended();
  }

  private get after(): string | null {
    const id = this.current;
    if (id === null || this.loop === 'single') return null;
    if (this.loop === 'one' && this.items.includes(id)) return id;
    return this.beside(1);
  }

  private beside(by: -1 | 1): string | null {
    const id = this.current;
    if (id === null) return null;
    const { items, loop } = this;
    if (loop === 'shuffle') {
      if (by === 1) return this.shuffled;
      const round = [...this.danced];
      return round.slice(0, round.indexOf(id)).findLast((item) => items.includes(item)) ?? null;
    }
    const index = items.indexOf(id);
    const to = index < 0 ? this.gap + (by === 1 ? 0 : -1) : index + by;
    return items[to] ?? (loop === 'all' ? items[by === 1 ? 0 : items.length - 1] : null) ?? null;
  }

  get sides(): { previous: boolean; next: boolean } {
    const previous = this.beside(-1), next = this.beside(1);
    return { previous: previous !== null && previous !== this.current, next: next !== null && next !== this.current };
  }

  skip(by: -1 | 1): boolean {
    const to = this.beside(by);
    return to !== null && to !== this.current && this.send(to, by === 1);
  }

  /** Keep the choice already being made ahead while it still fits the round. */
  private pick(): void {
    const left = this.items.filter((id) => !this.danced.has(id));
    const choices = left.length ? left : this.items.filter((id) => id !== this.current || this.items.length === 1);
    this.priority = this.priority.filter((id) => choices.includes(id));
    this.shuffled = this.priority[0] ?? (this.shuffled && choices.includes(this.shuffled) ? this.shuffled
      : choices[Math.floor(Math.random() * choices.length)] ?? null);
  }

  private advance(): void {
    const next = this.after;
    if (next !== null && !this.ports.yields(this.play!.playId)) this.send(next);
    else {
      this.play = null;
      this.stoppedAt = next;
      this.ports.ended();
    }
  }

  private send(id: string, onward = true): boolean {
    const repeating = this.loop === 'one', { now, resume } = this;
    // Sending gives up a play that still waits: its answer is no end of the show.
    this.play = null;
    const playId = this.ports.send(id, this.speed, repeating);
    this.play = playId === null ? null : { id, playId, repeating, started: false, time: 0 };
    this.stoppedAt = playId === null ? id : null;
    if (now !== null || resume !== null || playId === null) this.ports.ended();
    if (playId === null) return false;
    if (this.loop === 'shuffle') {
      if (onward && this.shuffled === id && this.danced.has(id)) this.danced.clear();
      this.danced.add(id);
      this.shuffled = null;
      this.pick();
    }
    return true;
  }
}
