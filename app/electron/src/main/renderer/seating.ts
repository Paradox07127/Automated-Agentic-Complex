import type { C3Message } from '../../common/c3.ts';
import type { CommandResult, HostLink } from './link.ts';

const SENDS = 20, RETRY_MS = 500;

/** Which seat of the card table a renderer's player has: Dou Dizhu's corner or the usual one. The game may change at the open table. */
export class Seating {
  private readonly link: Pick<HostLink, 'sendRoom'>;
  private readonly moved: (ack: C3Message | null) => void;
  private landlord = false;
  /** The seat the player has; null without one. */
  private has: boolean | null = null;
  /** Bumped at each open and close: an answer from before changes nothing. */
  private turn = 0;
  private moving = false;

  constructor(link: Pick<HostLink, 'sendRoom'>, moved: (ack: C3Message | null) => void = () => {}) {
    this.link = link;
    this.moved = moved;
  }

  open(done: (r: CommandResult, ack: C3Message | null) => void): boolean {
    this.close();
    const turn = this.turn, landlord = this.landlord;
    return this.link.sendRoom({ open: true, landlord }, (r, ack) => {
      if (r.ok && turn === this.turn) this.has = landlord;
      done(r, ack);
      if (turn === this.turn) this.move();
    });
  }

  close(): void {
    this.turn += 1;
    this.has = null;
    this.moving = false;
  }

  /** The lobby keeps the seats of the last game. */
  game(g: Record<string, unknown>): void {
    if (g.mode === 'lobby') return;
    this.landlord = g.mode === 'landlord';
    this.move();
  }

  private move(sends = 1): void {
    if (this.has === null || this.moving || this.has === this.landlord) return;
    const turn = this.turn, landlord = this.landlord;
    this.moving = this.link.sendRoom({ open: true, landlord }, (r, ack) => {
      if (turn !== this.turn) return;
      if (!r.ok && r.reason === 'busy' && sends < SENDS) {
        setTimeout(() => {
          if (turn !== this.turn) return;
          this.moving = false;
          this.move(sends + 1);
        }, RETRY_MS);
        return;
      }
      this.moving = false;
      if (!r.ok) return;
      this.has = landlord;
      this.moved(ack);
      this.move();
    });
  }
}
