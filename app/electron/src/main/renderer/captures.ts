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
  /** What the running renderer was last told, first by its launch argument; null when a lost link leaves that unknown. */
  private told: boolean | null = null;
  /** She answered that she could not do what she was last told. */
  private refused = false;
  private held = false;
  private turn = 0;

  constructor(link: Pick<HostLink, 'sendSetRender' | 'on'>, mode: () => CaptureMode, restart: () => void) {
    this.link = link;
    this.mode = mode;
    this.restart = restart;
    link.on((e) => {
      if (e.kind === 'lost') this.begin(null);
      else if (e.kind === 'hello') {
        this.held = this.told === true;
        this.saved();
      }
    });
  }

  /** A renderer was launched just now, with the setting as it is. */
  started(): void { this.begin(this.mode() === 'always'); }

  private begin(told: boolean | null): void {
    this.turn += 1;
    this.told = told;
    this.held = told === true;
    this.refused = false;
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
    if (on === this.told) {
      // A new start takes the setting or shows no window, so it helps only where the setting asks for the same. A share goes on with her masked.
      if (this.refused && !this.sharing && on === (mode === 'always')) {
        this.refused = false;
        this.restart();
      }
      return;
    }
    const was = this.told, turn = ++this.turn;
    this.told = on;
    this.held = this.refused = false;
    const sent = this.link.sendSetRender({ hide_on_capture: on }, (r) => {
      if (r.ok) setTimeout(() => { if (turn === this.turn) this.held = on; }, SETTLE_MS);
      else if (turn === this.turn && r.reason !== 'timeout' && r.reason !== 'disconnected') {
        this.refused = true;
        this.saved();
      }
    });
    // Her hello sends it.
    if (!sent) this.told = was;
  }
}
