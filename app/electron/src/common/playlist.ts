// The desktop queue follows the dance by id across edits and the renderer's answers by play id.
import type { DanceTrim } from '../../../../protocol/ui-bridge/motion.mts';
import type { DanceLoop, DanceShelf, DancesPlayResult } from '../../../../protocol/ui-bridge/dances.mts';
import type { ActionPlayed } from './c3.ts';

export type Songs = ReadonlyMap<string, DanceTrim | null>;

/** Where a dance that a restart cut goes on: the second of it, standing there when `paused`. */
export interface PlayFrom {
  at: number;
  paused: boolean;
}

/** A place a restart cut a dance at, and what the user had set for that play alone: its speed, and the part it repeats. */
interface CutPlay extends PlayFrom {
  rate: number;
  part: [number, number] | null;
}

interface PlaylistPorts {
  /** Without `from` it begins where what she dances of it does. Null when it is not sent. */
  send(id: string, speed: number, loop: boolean, from?: PlayFrom): string | null;
  stop(playId: string): void;
  ahead(id: string): void;
  /** A play the user picked after the play `playId` waits to follow it. */
  yields(playId: string): boolean;
  /** `part`: the one it repeated before a restart. */
  started(id: string, part: [number, number] | null): void;
  /** What the pages are told of the queue is another now. */
  changed(): void;
}

interface Play {
  id: string;
  playId: string;
  /** What she dances of it, as her renderer took it at the start. */
  trim: DanceTrim | null;
  started: boolean;
  repeating: boolean;
  time: number;
  /** Where it was sent from, or is to go on from; null for its start. */
  from: CutPlay | null;
  /** Kept for her next renderer, which does not have it yet. */
  held: boolean;
}

/** Seconds from either end within which a repeat's wrap is seen: progress comes every 0.25 s, at double speed at most. */
const WRAP_S = 1;

export class PlaylistPlayer {
  private readonly ports: PlaylistPorts;
  /** What she can play, and what she dances of each; null for all. */
  private songs: Songs = new Map();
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
  /** Seeks she has yet to answer. */
  private seeking = 0;
  /** Dances put next, the latest first, where the order of the queue does not say what comes next. */
  private priority: string[] = [];
  /** `DancesState.left` and `refused`. */
  left: number | null = null;
  refused: { id: string; reason: string } | null = null;

  constructor(ports: PlaylistPorts) {
    this.ports = ports;
  }

  get current(): string | null { return this.play?.id ?? null; }
  get playId(): string | null { return this.play?.playId ?? null; }
  get now(): string | null { return this.play?.started ? this.play.id : null; }
  get resume(): string | null { return this.play ? null : this.stoppedAt; }
  /** The dance after the place of one taken out during its play, leaving out `moved`; null at the end. */
  following(moved: string[]): string | null { return this.items.slice(this.gap).find((id) => !moved.includes(id)) ?? null; }

  /** The dance a play from `start`, or from none, begins with; undefined when she can play none. */
  first({ queue, loop }: DanceShelf, songs: Songs, start: string | undefined): string | undefined {
    const at = start === undefined ? 0 : queue.indexOf(start), items = queue.filter((id) => songs.has(id));
    if (at < 0) return undefined;
    return start === undefined && loop === 'shuffle' ? items[Math.floor(Math.random() * items.length)]
      : queue.slice(at).find((id) => songs.has(id)) ?? (loop === 'all' || loop === 'shuffle' ? items[0] : undefined);
  }

  start(shelf: DanceShelf, songs: Songs, start: string | undefined, resume: boolean): DancesPlayResult {
    const first = this.first(shelf, songs, start);
    return first === undefined ? { ok: false, reason: 'empty' } : this.begin(shelf, songs, first, resume);
  }

  /** Her renderer ends for a restart: the play waits for the next one with its place in the queue, which can change meanwhile. Without
   *  `from`, where she was in it, it goes on from where it was sent from. */
  hold(from: CutPlay | null): void {
    const p = this.play!;
    this.play = { ...p, started: false, held: true, from: from ?? p.from };
  }

  /** Sends the play held, `songs` being what she can play now. */
  goOn(shelf: DanceShelf, songs: Songs): void {
    const { id, from } = this.play!;
    this.lost.clear();
    this.edit(shelf, undefined, songs);
    this.send(id, false, from);
  }

  private begin({ queue, speed, loop }: DanceShelf, songs: Songs, first: string, resume: boolean): DancesPlayResult {
    const items = queue.filter((id) => songs.has(id));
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

  /** `undone`: the queue is as it was before, and of the dances put next only those still right after this one stay so. */
  edit(shelf: DanceShelf, next?: string[], songs = this.songs, undone = false): void {
    const id = this.current;
    if (id === null) return;
    const before = this.after, items = shelf.queue.filter((item) => songs.has(item) && !this.lost.has(item));
    if (!items.includes(id)) {
      const put = next ? items.findIndex((item) => next.includes(item)) : -1;
      this.gap = put >= 0 ? put : this.place(id, items);
    }
    if (this.loop !== shelf.loop) {
      this.danced = new Set([id]);
      this.priority = [];
      this.shuffled = null;
    }
    this.songs = songs;
    this.items = items;
    this.loop = shelf.loop;
    if (next && this.loop !== 'off' && this.loop !== 'all') {
      const put = items.filter((item) => next.includes(item) && item !== id);
      for (const item of put) this.danced.delete(item);
      this.priority = [...put, ...this.priority.filter((item) => !put.includes(item))];
    }
    this.priority = this.priority.filter((item) => items.includes(item));
    if (undone) {
      const rest = items.slice(items.includes(id) ? items.indexOf(id) + 1 : this.gap), end = rest.findIndex((item) => !this.priority.includes(item));
      const kept = end < 0 ? rest : rest.slice(0, end);
      if (this.priority.some((item) => item === this.shuffled && !kept.includes(item))) this.shuffled = null;
      this.priority = kept;
    }
    if (this.loop === 'shuffle') this.pick();
    const after = this.after;
    if (this.now && after !== before && after && after !== id) this.ports.ahead(after);
  }

  /** Where `items`, without `id`, go on after it. */
  private place(id: string, items: string[]): number {
    const at = this.items.indexOf(id);
    const following = this.items.slice(at < 0 ? this.gap : at + 1).find((item) => items.includes(item));
    if (following) return items.indexOf(following);
    const previous = this.items.slice(0, at < 0 ? this.gap : at).findLast((item) => items.includes(item));
    return previous ? items.indexOf(previous) + 1 : 0;
  }

  setSpeed(speed: number): void { this.speed = speed; }

  /** The renderer repeats whole dances without a completion. The first progress of the next pass ends a released repeat. */
  progress(playId: string, time: number, duration: number): void {
    const p = this.play;
    if (!p?.repeating || p.playId !== playId) return;
    const { from, to } = p.trim ?? { from: 0, to: duration };
    const wrapped = this.seeking === 0 && time < from + WRAP_S && p.time > to - WRAP_S && time < p.time;
    p.time = time;
    if (!wrapped) return;
    const last = this.left === 1;
    if (!last && this.loop === 'one' && this.after === p.id) return this.passed();
    this.ports.stop(playId);
    this.advance();
  }

  sought(): void { if (this.play) this.play.time = 0; }

  /** Until `done`, her answer to a seek, her progress can be of either side of it. */
  async seek(done: Promise<void>): Promise<void> {
    this.seeking += 1;
    try {
      await done;
      this.sought();
    } finally {
      this.seeking -= 1;
    }
  }

  received({ play_id, phase, reason }: ActionPlayed): void {
    const p = this.play;
    if (!p || p.playId !== play_id) return;
    if (phase === 'started') {
      p.started = true;
      this.ports.started(p.id, p.from?.part ?? null);
      const next = this.after;
      if (next && next !== p.id) this.ports.ahead(next);
    } else if (phase === 'completed') this.advance();
    else if (reason === 'dance_not_made') {
      // It counts for none of the dances `left`.
      if (this.left !== null) this.left += 1;
      this.lost.add(p.id);
      const at = this.items.indexOf(p.id);
      if (at >= 0) {
        this.gap = at;
        this.items = this.items.filter((id) => id !== p.id);
      }
      if (this.loop === 'shuffle') this.pick();
      this.advance();
    }
    else {
      if (phase === 'rejected') this.refused = { id: p.id, reason: reason ?? 'failed' };
      this.end();
    }
  }

  /** One more of the dances `left` is over. */
  private passed(): void {
    if (this.left === null) return;
    this.left -= 1;
    this.ports.changed();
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
    this.left = null;
    this.ports.changed();
  }

  private get after(): string | null {
    const id = this.current;
    if (id === null) return null;
    if (this.loop === 'one' || this.loop === 'single') {
      const put = this.priority.find((item) => this.items.includes(item));
      if (put !== undefined) return put;
      if (this.loop === 'single') return null;
      if (this.items.includes(id)) return id;
    }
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
    if (this.play?.held) return { previous: false, next: false };
    const previous = this.beside(-1), next = this.beside(1);
    return { previous: previous !== null && previous !== this.current, next: next !== null && next !== this.current };
  }

  skip(by: -1 | 1): boolean {
    if (this.play?.held) return false;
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
    const over = this.left !== null && --this.left === 0, next = over ? null : this.after;
    if (next !== null && !this.ports.yields(this.play!.playId)) this.send(next);
    else {
      // The queue goes on after the last of those `left`.
      this.stoppedAt = over ? this.after : next;
      this.left = null;
      this.play = null;
      this.ports.changed();
    }
  }

  private send(id: string, onward = true, from: CutPlay | null = null): boolean {
    const repeating = this.loop === 'one';
    // Sending gives up a play that still waits: its answer is no end of the show.
    this.play = null;
    this.refused = null;
    const playId = this.ports.send(id, from?.rate ?? this.speed, repeating, from ?? undefined);
    this.play = playId === null ? null : { id, playId, trim: this.songs.get(id) ?? null, repeating, started: false, time: from?.at ?? 0, from, held: false };
    this.stoppedAt = playId === null ? id : null;
    if (playId === null) {
      this.refused = { id, reason: 'not_started' };
      this.left = null;
      this.ports.changed();
      return false;
    }
    this.priority = this.priority.filter((item) => item !== id);
    if (this.loop === 'shuffle') {
      if (onward && this.shuffled === id && this.danced.has(id)) this.danced.clear();
      this.danced.add(id);
      this.shuffled = null;
      this.pick();
    }
    this.ports.changed();
    return true;
  }
}
