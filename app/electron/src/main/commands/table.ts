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
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';

const ROOM_SEAT = 'room_seat';

/** The renderers open her table for a C3 `room` dir whose last part is this. */
const TABLE_ROOM = 'cardtable';

/** build_components.py `stage_props`. */
const PROPS_COMPONENT = 'props.cardtable', PROPS_FILE = 'cardtable.acchar';

export function propsPackage(o: { contents: string | null; resources: string; repo: string; env: Record<string, string | undefined> }): string | null {
  const path = o.contents !== null ? join(o.resources, 'components', PROPS_COMPONENT, 'payload', PROPS_FILE)
    : o.env.AAC_PROPS ? resolve(o.env.AAC_PROPS) : join(o.repo, '.local', 'props', PROPS_FILE);
  try {
    return statSync(path).isFile() ? path : null;
  } catch {
    return null;
  }
}

type FeedRoom = { seq: number; requestId: string; open: string; station: string; stage: 'band' }
  | { seq: number; requestId: string; close: true };

/** Points from the top-left of her window. */
interface RoomSeat { head: Region; hand: Region }

function feedRoom(e: StreamEvent): FeedRoom | null {
  const v = e.event === 'room' ? asObject(parseJson(e.data)) : null;
  if (!v || !Number.isInteger(v.seq) || typeof v.request_id !== 'string') return null;
  const seq = v.seq as number, requestId = v.request_id, { open, station, stage } = v;
  if (v.close === true) return { seq, requestId, close: true };
  return typeof open === 'string' && typeof station === 'string' && stage === 'band' ? { seq, requestId, open, station, stage } : null;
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

type TableOverlay = Pick<CardsOverlayWindow, 'open' | 'start' | 'close' | 'place' | 'toPage' | 'seat'>;

interface CardTableOptions {
  link: Pick<HostLink, 'sendRoom' | 'avatarFrame' | 'on'>;
  overlay(): TableOverlay | null;
  character(): string | null;
  props(): string | null;
  fromC3(b: Box): Rect;
  post(path: string, body: unknown): Promise<{ status: number }>;
  get(path: string): Promise<{ status: number; body: Record<string, unknown> | null }>;
  log(line: string): void;
  notify(text: string): void;
}

const CLOSE_SENDS = 4, CLOSE_RETRY_MS = 500;

type Why = 'noCharacter' | 'noProps' | 'unsupported' | 'unknownRoom' | 'busy' | 'unknown';
const notOpened = (why: Why) => i18n.t('appMain:desktop.tableNotOpened', { why: i18n.t(`appMain:desktop.tableWhy.${why}`) });

export class CardTable {
  private readonly o: CardTableOptions;
  /** Bumped at each room event and each end: an ack that comes after either changes nothing. */
  private turn = 0;
  private table = false;
  private seat: RoomSeat | null = null;

  constructor(o: CardTableOptions) {
    this.o = o;
    o.link.on((e) => this.linkEvent(e));
  }

  readonly feed = (e: StreamEvent): void => {
    if (e.event === 'blackjack') {
      // agentd has no game any more: the final results kept up go down.
      if (!this.table && this.o.overlay()?.open && asObject(parseJson(e.data))?.game === null) this.end();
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
    if ('close' in c) {
      this.table = false;
      // The game's last close: the overlay stays up for its final results.
      const over = this.game().then((g) => g?.phase === 'game_over');
      let sends = 1;
      const closed = (r: CommandResult) => {
        if (!r.ok && r.reason === 'busy' && turn === this.turn && sends < CLOSE_SENDS) {
          sends += 1;
          setTimeout(() => {
            if (turn !== this.turn) answer(r);
            else if (!this.o.link.sendRoom({ close: true }, closed)) closed({ ok: false, reason: 'unsupported' });
          }, CLOSE_RETRY_MS);
          return;
        }
        answer(r);
        if (turn !== this.turn) return;
        void over.then((final) => {
          if (turn !== this.turn) return;
          if (final) this.seat = null;
          else this.end();
        });
      };
      if (!this.o.link.sendRoom({ close: true }, closed)) closed({ ok: false, reason: 'unsupported' });
      return;
    }
    // A refused open ends the table here too: a close still on its way is stale and would leave the overlay up.
    const refuse = (reason: string, why: Why) => {
      this.end();
      answer({ ok: false, reason });
      this.o.notify(notOpened(why));
    };
    if (c.open !== TABLE_ROOM) return refuse('unknown_room', 'unknownRoom');
    if (this.o.character() === null) return refuse('the card table cannot open: she has no character', 'noCharacter');
    const props = this.o.props();
    if (props === null) return refuse('the card table cannot open: the app has no card table props package (cardtable.acchar)', 'noProps');
    this.table = true;
    this.seat = null;
    const opened = (r: CommandResult, ack: C3Message | null) => {
      answer(r);
      if (turn !== this.turn) return;
      if (!r.ok) {
        this.end();
        this.o.notify(notOpened(r.reason === 'busy' || r.reason === 'unsupported' ? r.reason : 'unknown'));
        return;
      }
      this.seat = roomSeat(ack) ?? this.seat;
      this.o.overlay()?.start(() => this.quit());
      this.push();
    };
    // The hosts read the table from the props package they were launched with; the dir only names it.
    if (!this.o.link.sendRoom({ open: join(props, 'interaction', TABLE_ROOM), station: c.station, stage: c.stage }, opened)) {
      refuse('unsupported', 'unsupported');
    }
  };

  async reload(): Promise<void> {
    const final = !this.table;
    if (final && !this.o.overlay()?.open) return;
    const turn = this.turn;
    const game = await this.game();
    if (turn !== this.turn || (game !== null && (final || game.phase !== 'game_over'))) return;
    if (final) {
      this.o.log('FEED room final results closed: agentd has no game');
      this.leave();
      return;
    }
    this.o.log('FEED room closed: agentd has no game at the open table');
    this.o.link.sendRoom({ close: true });
    this.leave();
  }

  private async game(): Promise<Record<string, unknown> | null> {
    try {
      const r = await this.o.get('/play/blackjack'), game = r.status === 200 ? r.body?.game : null;
      return isObject(game) ? game : null;
    } catch {
      return null;
    }
  }

  hidden(): void {
    if (this.table || this.o.overlay()?.open) this.leave();
  }

  screensChanged(): void {
    this.o.overlay()?.place();
    this.push();
  }

  private linkEvent(e: LinkEvent): void {
    if (e.kind === 'lost') {
      if (this.table || this.o.overlay()?.open) this.quit();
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
    this.table = false;
    this.seat = null;
    this.o.overlay()?.close();
  }
}
