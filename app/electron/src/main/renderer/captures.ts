import type { CaptureMode } from '../../common/settings.ts';
import type { HostLink } from './link.ts';

/** After her answer a 10 fps track may still give a picture taken before it. */
const SETTLE_MS = 300;

/** Windows: has the system leave her out of every capture while the setting is `always`, and while the screen is shared with
 *  her, so that she sees what is behind herself, unless it is `never`; whatever it is, while a program plays a game from
 *  pictures of the screen. */
export class CaptureExclusion {
  private readonly link: Pick<HostLink, 'sendSetRender' | 'on'>;
  private readonly mode: () => CaptureMode;
  private readonly restart: () => void;
  private sharing = false;
  private driven = false;
  /** What the running renderer was last told, first by its launch argument. */
  private told = false;
  private held = false;
  private turn = 0;

  constructor(link: Pick<HostLink, 'sendSetRender' | 'on'>, mode: () => CaptureMode, restart: () => void) {
    this.link = link;
    this.mode = mode;
    this.restart = restart;
    link.on((e) => {
      if (e.kind !== 'hello' && e.kind !== 'lost') return;
      this.turn += 1;
      this.told = this.held = mode() === 'always';
      if (e.kind === 'hello') this.saved();
    });
  }

  /** No capture has her in it. */
  get excluded(): boolean { return this.held; }

  share(on: boolean): void {
    this.sharing = on;
    this.saved();
  }

  gameDriven(on: boolean): void {
    this.driven = on;
    this.saved();
  }

  /** The setting may have changed. */
  saved(): void {
    const mode = this.mode(), on = mode === 'always' || this.driven || (this.sharing && mode === 'together');
    if (on === this.told) return;
    this.told = on;
    this.held = false;
    const turn = ++this.turn;
    const sent = this.link.sendSetRender({ hide_on_capture: on }, (r) => {
      if (r.ok) setTimeout(() => { if (turn === this.turn) this.held = on; }, SETTLE_MS);
      // A new start takes the setting or shows no window; a share goes on with her masked.
      else if (r.reason !== 'timeout' && r.reason !== 'disconnected' && !this.sharing) this.restart();
    });
    // Her next start takes the setting.
    if (!sent) this.told = !on;
  }
}
