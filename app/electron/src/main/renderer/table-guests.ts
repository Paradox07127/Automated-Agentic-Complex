import { runEndpoint } from '../../common/agentd.ts';
import type { CaptureMode } from '../../common/settings.ts';
import { CaptureExclusion } from './captures.ts';
import { HostLink, type LinkOptions } from './link.ts';
import { sendLiveRender } from './saved.ts';
import { Seating } from './seating.ts';
import { RendererSupervisor, type RendererOptions } from './supervisor.ts';

interface Options {
  host: Pick<LinkOptions, 'transport' | 'pid' | 'build' | 'fps' | 'log'>;
  launch(): Pick<RendererOptions, 'config' | 'settings' | 'state' | 'platform' | 'placement' | 'captureDir' | 'props'> & Required<Pick<RendererOptions, 'picture'>>;
  window(): number | null;
  captureMode?: () => CaptureMode;
  changed(): void;
  failed(): void;
}

interface Guest {
  id: string;
  renderer: RendererSupervisor;
  link: HostLink;
  seating: Seating;
  captures: CaptureExclusion | null;
  settings: () => Record<string, unknown>;
  started: Promise<void>;
  ready: boolean;
  stopped: boolean;
  action: string | null;
}

/** Each side player has its own native actor and motion clock, but no desktop companion. */
export class TableGuests {
  private readonly options: Options;
  private readonly seats = new Map<number, Guest>();
  private readonly closing = new Set<Promise<void>>();
  private serial = 0;
  private sharing = false;
  private paused = false;

  constructor(options: Options) { this.options = options; }

  setSystemPaused(paused: boolean): void {
    this.paused = paused;
    for (const g of this.seats.values()) g.link.setSystemPaused(paused);
  }

  fpsSettingsChanged(): void {
    for (const g of this.seats.values()) g.link.fpsSettingsChanged();
  }

  share(on: boolean): void {
    this.sharing = on;
    for (const g of this.seats.values()) g.captures?.share(on);
  }

  captureSettingsChanged(): void {
    for (const g of this.seats.values()) g.captures?.saved();
  }

  renderLive(keys: string[]): void {
    for (const g of this.seats.values()) {
      if (g.stopped || !g.link.connected) continue;
      sendLiveRender(g.link, g.settings(), keys, () => {}, (line) => this.options.host.log(`table guest=${g.id} ${line}`));
    }
  }

  pids(): number[] {
    return [...this.seats.values()].map(g => g.renderer.pid).filter(pid => pid !== undefined);
  }

  sync(game: Record<string, unknown>, actions?: unknown): void {
    const ids = Array.isArray(game.guests) ? game.guests : [];
    for (const index of [0, 1]) {
      const id: unknown = ids[index];
      let guest = this.seats.get(index);
      if (guest && guest.id !== id) {
        this.remove(guest);
        this.seats.delete(index);
        guest = undefined;
      }
      if (typeof id !== 'string' || !id) continue;
      if (!guest) {
        guest = this.create(index, id);
        this.seats.set(index, guest);
      }
      guest.seating.game(game);
      const action: unknown = Array.isArray(actions) ? actions[index] : null;
      guest.action = typeof action === 'string' ? action : null;
      this.play(guest);
    }
  }

  private play(g: Guest): void {
    if (!g.ready || !g.action || g.stopped) return;
    // Consecutive deals may arrive before the same gesture has finished.
    if (g.link.playingAction !== g.action) g.link.playListed(g.id, g.action, 1, false);
    g.action = null;
  }

  private create(index: number, id: string): Guest {
    const o = this.options, launch = o.launch(), host = o.host;
    const path = runEndpoint(launch.config.supportDir, `seat-${process.pid}-${++this.serial}`, launch.platform, process.getuid?.() ?? 0);
    const link = new HostLink({ ...host, path, worn: {
      by: (look) => launch.config.worn.find((w) => w.id === look)?.by ?? null,
      lost: (_character, look, failure) => fail(`${look} ${failure.code}`),
    } });
    link.clickThroughAll = true;
    link.setSystemPaused(this.paused);
    const fail = (why: string) => {
      if (g.stopped) return;
      host.log(`table guest=${id} failed: ${why}`);
      this.remove(g);
      o.failed();
    };
    const renderer = new RendererSupervisor({ ...launch, link, character: () => id,
      tableSeat: { side: index === 0 ? 'left' : 'right', window: o.window() ?? 0 },
      onStatus: (state) => {
        if (state.kind === 'running') captures?.started();
        o.changed();
      }, onFailed: fail });
    const captures = o.captureMode ? new CaptureExclusion(link, o.captureMode, () => fail('capture exclusion')) : null;
    captures?.share(this.sharing);
    const seating = new Seating(link);
    const g: Guest = { id, link, seating, renderer, captures, settings: launch.settings, started: link.start(), ready: false, stopped: false, action: null };
    link.on(e => {
      if (g.stopped) return;
      if (e.kind === 'lost' || e.kind === 'watchdog') return fail(e.kind);
      if (e.kind !== 'hello') return;
      if (link.currentCharacter !== id) return fail('character unavailable');
      if (!seating.open(result => {
        if (!result.ok) return fail(result.reason);
        g.ready = true;
        this.play(g);
      })) fail('unsupported');
    });
    void g.started.then(() => {
      if (g.stopped) return;
      if (!launch.config.characters.some(c => c.id === id && c.renderEnabled !== false)) return fail('no model');
      renderer.start();
    });
    return g;
  }

  private remove(g: Guest): void {
    if (g.stopped) return;
    // Leave a failed seat marked until the roster changes, so each turn cannot relaunch it.
    g.stopped = true;
    const done = g.started.then(() => g.renderer.stop()).finally(() => {
      g.link.stop();
      this.closing.delete(done);
      this.options.changed();
    });
    this.closing.add(done);
  }

  async stop(): Promise<void> {
    for (const g of this.seats.values()) this.remove(g);
    this.seats.clear();
    await Promise.all(this.closing);
  }
}
