// 桌面打牌's table room: agentd opens it at a game's start and closes it at the game's end with `/feed` `room` events. The
// shell sends each to the renderer as C3 `room` (HostLink.sendRoom), answers it with `POST /play/blackjack/receipts`, and
// keeps the cards overlay up while she sits at the table, told where her head and her cards are. Platform-free.
import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Box, C3Message } from '../../common/c3.ts';
import { i18n } from '../../common/i18n.ts';
import type { StreamEvent } from '../../common/page.ts';
import type { Rect } from '../../common/placement.ts';
import type { CardsOverlayWindow } from '../cards-overlay.ts';
import { finite, type Region } from '../interactive-overlay.ts';
import type { CommandResult, HostLink, LinkEvent } from '../renderer/link.ts';

/** The renderer's C3 event with her seat as the open's ack has it, sent again when its camera or window changes. */
export const ROOM_SEAT = 'room_seat';

/** The one room agentd opens; the renderer hosts open her table for a C3 `room` dir whose last part is this. */
export const TABLE_ROOM = 'cardtable';

/** The app's component holding the props package every character's table draws (build_components.py `stage_props`), and
 *  its file. */
export const PROPS_COMPONENT = 'props.cardtable', PROPS_FILE = 'cardtable.acchar';

/** The props package file: in a packaged app (`contents` not null) PROPS_COMPONENT's under `resources`; in a repo launch
 *  `env.AAC_PROPS`, else `<repo>/.local/props/cardtable.acchar`. Null when no file is there. */
export function propsPackage(o: { contents: string | null; resources: string; repo: string; env: Record<string, string | undefined> }): string | null {
  const path = o.contents !== null ? join(o.resources, 'components', PROPS_COMPONENT, 'payload', PROPS_FILE)
    : o.env.AAC_PROPS ? resolve(o.env.AAC_PROPS) : join(o.repo, '.local', 'props', PROPS_FILE);
  try {
    return statSync(path).isFile() ? path : null;
  } catch {
    return null;
  }
}

/** seq: the feed event's. `open`: the room's id. */
export type FeedRoom = { seq: number; requestId: string; open: string; station: string; stage: 'band' }
  | { seq: number; requestId: string; close: true };

/** Her head and her cards on the table, in points from the top-left of her window. */
export interface RoomSeat { head: Region; hand: Region }

const OPEN_KEYS = ['seq', 'request_id', 'open', 'station', 'stage'], CLOSE_KEYS = ['seq', 'request_id', 'close'];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Null for another event or one that does not decode. */
export function feedRoom(e: { event: string; data: string }): FeedRoom | null {
  if (e.event !== 'room') return null;
  let v: unknown;
  try {
    v = JSON.parse(e.data);
  } catch {
    return null;
  }
  if (!isObject(v) || !Number.isInteger(v.seq) || typeof v.request_id !== 'string' || !/^[0-9a-f]{16}$/.test(v.request_id)) return null;
  const keys = Object.keys(v), seq = v.seq as number, requestId = v.request_id;
  if (v.close === true) return keys.every((k) => CLOSE_KEYS.includes(k)) ? { seq, requestId, close: true } : null;
  const { open, station, stage } = v;
  return keys.every((k) => OPEN_KEYS.includes(k)) && typeof open === 'string' && open !== '' && typeof station === 'string'
    && station !== '' && stage === 'band' ? { seq, requestId, open, station, stage } : null;
}

/** A feed `blackjack` event's data says agentd has no game. */
function noGame(data: string): boolean {
  try {
    const v: unknown = JSON.parse(data);
    return isObject(v) && v.game === null;
  } catch {
    return false;
  }
}

const region = (v: unknown): Region | null => (isObject(v) && finite(v.x, v.y, v.width, v.height) && (v.width as number) >= 0
  && (v.height as number) >= 0 ? { x: v.x as number, y: v.y as number, width: v.width as number, height: v.height as number } : null);

/** `head` and `hand` of an open's ack or a ROOM_SEAT event; null without both. */
export function roomSeat(m: C3Message | null): RoomSeat | null {
  const head = region(m?.head), hand = region(m?.hand);
  return head && hand ? { head, hand } : null;
}

/** `r`, in points from the top-left of her window, in the placement space (y up), where her window's frame is `frame`. */
export function windowToPlacement(r: Region, frame: Rect): Rect {
  return { x: frame.x + r.x, y: frame.y + frame.h - (r.y + r.height), w: r.width, h: r.height };
}

export type TableOverlay = Pick<CardsOverlayWindow, 'open' | 'start' | 'close' | 'place' | 'toPage' | 'seat'>;

export interface CardTableOptions {
  link: Pick<HostLink, 'sendRoom' | 'avatarFrame' | 'on'>;
  overlay(): TableOverlay | null;
  /** Her character's id; null when she has none. */
  character(): string | null;
  /** The props package file; null when there is none (propsPackage). */
  props(): string | null;
  /** A C3 global rect in the placement space. */
  fromC3(b: Box): Rect;
  /** agentd's HTTP API. */
  post(path: string, body: unknown): Promise<{ status: number }>;
  get(path: string): Promise<{ status: number; body: Record<string, unknown> | null }>;
  /** The companion log. */
  log(line: string): void;
  /** A short line to the user on the desktop. */
  notify(text: string): void;
  /** The wait before a close the renderer refused as busy is sent again. */
  retryMs?: number;
}

/** Sends of a close the renderer refuses as busy, the first one too. */
const CLOSE_SENDS = 4;

/** Why the table did not open, as the user is told it: the shell's own refusals and the renderer's ack errors. */
type Why = 'noCharacter' | 'noProps' | 'unsupported' | 'unknownRoom' | 'busy' | 'unknown';
const RENDERER_WHY: Readonly<Record<string, Why>> = { unsupported: 'unsupported', busy: 'busy' };
const notOpened = (why: Why) => i18n.t('appMain:desktop.tableNotOpened', { why: i18n.t(`appMain:desktop.tableWhy.${why}`) });

/** `feed` is the `/feed` subscriber (AgentStore.subscribe), `reload` its reload after a gap or a reset (AgentStore.onReload).
 *  The renderer's answer, or `unsupported` when it does not list `room_switch`, goes back as the receipt. */
export class CardTable {
  private readonly o: CardTableOptions;
  /** Bumped at each room event and each end of the table: an ack that comes after either changes nothing here. */
  private turn = 0;
  /** An open was sent and neither closed nor refused. */
  private table = false;
  private seat: RoomSeat | null = null;

  constructor(o: CardTableOptions) {
    this.o = o;
    o.link.on((e) => this.linkEvent(e));
  }

  readonly feed = (e: StreamEvent): void => {
    if (e.event === 'blackjack') {
      // agentd has no game any more (she went to the lobby or left): the final results kept up go down.
      if (!this.table && this.o.overlay()?.open && noGame(e.data)) this.end();
      return;
    }
    const c = feedRoom(e);
    if (c === null) return;
    const turn = ++this.turn;
    const answer = (r: CommandResult) => {
      void this.o.post('/play/blackjack/receipts', { request_id: c.requestId, seq: c.seq, ok: r.ok, ...(r.ok ? {} : { reason: r.reason }) }).then(
        ({ status }) => this.o.log(`FEED room request=${c.requestId} ok=${r.ok}${r.ok ? '' : ` reason=${r.reason}`} receipt=${status}`),
        (error: unknown) => this.o.log(`FEED room request=${c.requestId} failed: ${error instanceof Error ? error.message : String(error)}`));
    };
    if ('close' in c) {
      this.table = false;
      // The game's last close: the overlay stays up for its final results, until she leaves or a new open takes it.
      const over = this.game().then((g) => g?.phase === 'game_over');
      let sends = 1;
      const closed = (r: CommandResult) => {
        if (!r.ok && r.reason === 'busy' && turn === this.turn && sends < CLOSE_SENDS) {
          sends += 1;
          setTimeout(() => {
            if (turn !== this.turn) answer(r);
            else if (!this.o.link.sendRoom({ close: true }, closed)) closed({ ok: false, reason: 'unsupported' });
          }, this.o.retryMs ?? 500);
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
    // A refused open ends the table here too: a close still on its way is stale by now and would leave the overlay up.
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
        this.o.notify(notOpened(RENDERER_WHY[r.reason] ?? 'unknown'));
        return;
      }
      this.seat = roomSeat(ack) ?? this.seat;
      this.o.overlay()?.start(() => this.quit());
      this.push();
    };
    // The hosts read the table from the props package they were launched with; the dir only names it, inside that file.
    if (!this.o.link.sendRoom({ open: join(props, 'interaction', TABLE_ROOM), station: c.station, stage: c.stage }, opened)) {
      refuse('unsupported', 'unsupported');
    }
  };

  /** agentd restarted, or its feed lost events: a table agentd no longer has a game for is closed, and final results kept
   *  up go down once agentd has no game at all. */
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

  /** agentd's game now; null without one or without agentd. */
  private async game(): Promise<Record<string, unknown> | null> {
    try {
      const r = await this.o.get('/play/blackjack'), game = r.status === 200 ? r.body?.game : null;
      return isObject(game) ? game : null;
    } catch {
      return null;
    }
  }

  /** She was hidden: the renderer drops the room with her. */
  hidden(): void {
    if (this.table || this.o.overlay()?.open) this.leave();
  }

  /** The displays changed: the overlay covers the display under her again and hears her seat in it. */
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

  /** Her seat, from her window's points to the overlay's page. */
  private push(): void {
    const overlay = this.o.overlay(), frame = this.o.link.avatarFrame, seat = this.seat;
    if (!overlay?.open || !frame || !seat) return;
    const f = this.o.fromC3(frame), head = overlay.toPage(windowToPlacement(seat.head, f)), hand = overlay.toPage(windowToPlacement(seat.hand, f));
    if (head && hand) overlay.seat({ head, hand });
  }

  /** The table went with the renderer or the overlay's page: agentd lets her body go and closes its game's room. */
  private quit(): void {
    void this.o.post('/play/blackjack/leave', {}).then(
      ({ status }) => this.o.log(`FEED room left: the table is gone leave=${status}`),
      (error: unknown) => this.o.log(`FEED room leave failed: ${error instanceof Error ? error.message : String(error)}`));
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
