import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Box, C3Message } from '../../common/c3.ts';
import { i18n } from '../../common/i18n.ts';
import { isObject, parseJson } from '../../common/json.ts';
import type { StreamEvent } from '../../common/page.ts';
import type { Rect } from '../../common/placement.ts';
import type { CardsOverlayWindow } from '../cards-overlay.ts';
import { finite, type Region } from '../interactive-overlay.ts';
import type { CommandResult, HostLink, LinkEvent } from '../renderer/link.ts';
import { Seating } from '../renderer/seating.ts';
import type { TableGuests } from '../renderer/table-guests.ts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';

const ROOM_SEAT = 'room_seat';

/** The props package of a launch without components (a development or `--config` run). */
export function propsPackage(repo: string, given: string | undefined): string | null {
  const path = given ? resolve(given) : join(repo, '.local', 'props', 'cardtable.acchar');
  try {
    return statSync(path).isFile() ? path : null;
  } catch {
    return null;
  }
}

type FeedRoom = { seq: number; requestId: string; open: boolean };

/** Points from the top-left of her window. */
interface RoomSeat { head: Region; hand: Region }

function feedRoom(e: StreamEvent): FeedRoom | null {
  const v = e.event === 'room' ? asObject(parseJson(e.data)) : null;
  if (!v || !Number.isInteger(v.seq) || typeof v.request_id !== 'string') return null;
  return { seq: v.seq as number, requestId: v.request_id, open: v.open === true };
}

const region = (v: unknown): Region | null => (isObject(v) && finite(v.x, v.y, v.width, v.height) && (v.width as number) >= 0
  && (v.height as number) >= 0 ? { x: v.x as number, y: v.y as number, width: v.width as number, height: v.height as number } : null);

function roomSeat(m: C3Message | null): RoomSeat | null {
  const head = region(m?.head), hand = region(m?.hand);
  return head && hand ? { head, hand } : null;
}

function windowToPlacement(r: Region, frame: Rect): Rect {
  return { x: frame.x + r.x, y: frame.y + frame.h - (r.y + r.height), w: r.width, h: r.height };
}

type TableOverlay = Pick<CardsOverlayWindow, 'open' | 'start' | 'stop' | 'place' | 'toPage' | 'seat'>;

interface CardTableOptions {
  guests: Pick<TableGuests, 'sync' | 'stop'>;
  link: Pick<HostLink, 'sendRoom' | 'avatarFrame' | 'on'>;
  overlay(): TableOverlay | null;
  character(): string | null;
  props(): string | null;
  /** The app has no art for the table: asks the user to download it. */
  needProps(): void;
  fromC3(b: Box): Rect;
  post(path: string, body: unknown): Promise<{ status: number }>;
  get(path: string): Promise<{ status: number; body: Record<string, unknown> | null }>;
  log(line: string): void;
  notify(text: string): void;
  /** The overlay is down. */
  ended(): void;
}

/** Longer than an open is refused a close: its two fades and up to a second between them. */
const CLOSE_SENDS = 12, CLOSE_RETRY_MS = 500;
const RELOAD_RETRY_MS = 2000;

type Why = 'noCharacter' | 'unsupported' | 'busy' | 'unknown';
const notOpened = (why: Why) => i18n.t('appMain:desktop.tableNotOpened', { why: i18n.t(`appMain:desktop.tableWhy.${why}`) });

export class CardTable {
  private readonly o: CardTableOptions;
  /** Bumped at each room event and each end: an ack that comes after either changes nothing. */
  private turn = 0;
  private table = false;
  /** An open waits for her to leave the last table. */
  private waiting = false;
  private seat: RoomSeat | null = null;
  private readonly seating: Seating;
  /** Until she has left the last table: the renderer refuses an open before. */
  private left: Promise<unknown> = Promise.resolve();

  constructor(o: CardTableOptions) {
    this.o = o;
    this.seating = new Seating(o.link, (ack) => {
      this.seat = roomSeat(ack) ?? this.seat;
      this.push();
    });
    o.link.on((e) => this.linkEvent(e));
  }

  /** The overlay with the user's hand is up. */
  get open(): boolean { return this.o.overlay()?.open ?? false; }

  readonly feed = (e: StreamEvent): void => {
    if (e.event === 'blackjack') {
      // agentd has no game any more: the overlay goes at once, and she leaves without it.
      const data = asObject(parseJson(e.data));
      if (data?.game === null && (this.waiting || this.table || this.o.overlay()?.open)) this.leave();
      else if (this.table && isObject(data?.game)) {
        this.seating.game(data.game);
        this.o.guests.sync(data.game, data.guest_actions);
      }
      return;
    }
    const c = feedRoom(e);
    if (c === null) return;
    const turn = ++this.turn;
    const answer = (r: CommandResult) => {
      void this.o.post('/play/blackjack/receipts', { request_id: c.requestId, seq: c.seq, ok: r.ok, ...(r.ok ? {} : { reason: r.reason }) }).then(
        ({ status }) => this.o.log(`FEED room request=${c.requestId} ok=${r.ok}${r.ok ? '' : ` reason=${r.reason}`} receipt=${status}`),
        (error: unknown) => this.o.log(`FEED room request=${c.requestId} failed: ${errorText(error)}`));
    };
    if (!c.open) {
      this.end();
      void this.close().then(answer);
      return;
    }
    this.waiting = false;
    // A refused open ends the table here too: a close still on its way is stale and would leave the overlay up.
    const refuse = (reason: string, tell: () => void) => {
      this.end();
      answer({ ok: false, reason });
      tell();
    };
    if (this.o.character() === null) return refuse('the card table cannot open: she has no character', () => this.o.notify(notOpened('noCharacter')));
    if (this.o.props() === null) return refuse('the card table cannot open: the app has no card table props package (cardtable.acchar)', () => this.o.needProps());
    const opened = (r: CommandResult, ack: C3Message | null) => {
      answer(r);
      if (turn !== this.turn) return;
      if (!r.ok) {
        this.end();
        // The renderer may still seat her.
        if (r.reason === 'timeout') void this.close();
        this.o.notify(notOpened(r.reason === 'busy' || r.reason === 'unsupported' ? r.reason : 'unknown'));
        return;
      }
      this.seat = roomSeat(ack) ?? this.seat;
      this.push();
    };
    this.waiting = true;
    // The page keeps the start of a game off until agentd says she sits.
    this.o.overlay()?.start(() => this.quit());
    void this.left.then(() => {
      if (turn !== this.turn) return answer({ ok: false, reason: 'the table was given up before it opened' });
      this.waiting = false;
      this.table = true;
      this.seat = null;
      if (!this.seating.open(opened)) refuse('unsupported', () => this.o.notify(notOpened('unsupported')));
    });
  };

  /** Sent once she has left the last table, again while the renderer is busy; its answer comes once her leaving motion ended. */
  private close(): Promise<CommandResult> {
    const closing = new Promise<CommandResult>((resolve) => {
      let sends = 0;
      const send = () => {
        sends += 1;
        if (!this.o.link.sendRoom({ close: true }, closed)) resolve({ ok: false, reason: 'unsupported' });
      };
      const closed = (r: CommandResult) => {
        if (!r.ok && r.reason === 'busy' && sends < CLOSE_SENDS) setTimeout(send, CLOSE_RETRY_MS);
        else resolve(r);
      };
      void this.left.then(send);
    });
    this.left = closing;
    return closing;
  }

  async reload(): Promise<void> {
    if (!this.table && !this.waiting) return;
    const turn = this.turn;
    const { status, body } = await this.o.get('/play/blackjack').catch(() => ({ status: 0, body: null }));
    if (turn !== this.turn) return;
    if (status === 0 || status >= 500) {  // it says nothing of the game
      setTimeout(() => { if (turn === this.turn) void this.reload(); }, RELOAD_RETRY_MS);
      return;
    }
    const game = body?.game;
    if (isObject(game)) {
      if (!this.table) return;
      this.seating.game(game);
      this.o.guests.sync(game);
      return;
    }
    this.o.log('FEED room closed: agentd has no game at the open table');
    if (this.table) void this.close();
    this.leave();
  }

  hidden(): void {
    if (this.waiting || this.table || this.o.overlay()?.open) this.leave();
  }

  screensChanged(): void {
    this.o.overlay()?.place();
    this.push();
  }

  private linkEvent(e: LinkEvent): void {
    if (e.kind === 'lost') {
      if (this.waiting || this.table || this.o.overlay()?.open) this.quit();
      return;
    }
    if (e.kind !== 'message' || !this.table) return;
    if (e.message.type === ROOM_SEAT) {
      const seat = roomSeat(e.message);
      if (seat === null) return this.o.log(`rejected type=${ROOM_SEAT} why=rects`);
      this.seat = seat;
      this.push();
    } else if (e.message.type === 'window_frame') {
      this.o.overlay()?.place();
      this.push();
    }
  }

  private push(): void {
    const overlay = this.o.overlay(), frame = this.o.link.avatarFrame, seat = this.seat;
    if (!overlay?.open || !frame || !seat) return;
    const f = this.o.fromC3(frame), head = overlay.toPage(windowToPlacement(seat.head, f)), hand = overlay.toPage(windowToPlacement(seat.hand, f));
    if (head && hand) overlay.seat({ head, hand });
  }

  private quit(): void {
    void this.o.post('/play/blackjack/leave', {}).then(
      ({ status }) => this.o.log(`FEED room left: the table is gone leave=${status}`),
      (error: unknown) => this.o.log(`FEED room leave failed: ${errorText(error)}`));
    this.leave();
  }

  private leave(): void {
    this.turn += 1;
    this.end();
  }

  private end(): void {
    this.seating.close();
    void this.o.guests.stop();
    this.waiting = false;
    this.table = false;
    this.seat = null;
    this.o.overlay()?.stop();
    this.o.ended();
  }
}
