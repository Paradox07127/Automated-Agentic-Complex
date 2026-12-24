import type { HostLink } from './link.ts';

/** After her answer a 10 fps track may still give a picture taken before it. */
const SETTLE_MS = 300;

/** Windows: has the system leave her out of every capture while `always` (the setting) says so, and while the screen is shared
 *  with her, so that she sees what is behind herself. */
export class CaptureExclusion {
  private readonly link: Pick<HostLink, 'sendSetRender' | 'on'>;
  private readonly always: () => boolean;
  private readonly restart: () => void;
  private sharing = false;
  /** What the running renderer was last told, first by its launch argument. */
  private told = false;
  private held = false;
  private turn = 0;

  constructor(link: Pick<HostLink, 'sendSetRender' | 'on'>, always: () => boolean, restart: () => void) {
    this.link = link;
    this.always = always;
    this.restart = restart;
    link.on((e) => {
      if (e.kind !== 'hello' && e.kind !== 'lost') return;
      this.turn += 1;
      this.told = this.held = always();
      if (e.kind === 'hello') this.saved();
    });
  }

  /** No capture has her in it. */
  get excluded(): boolean { return this.held; }

  share(on: boolean): void {
    this.sharing = on;
    this.saved();
  }

  /** The setting may have changed. */
  saved(): void {
    const on = this.sharing || this.always();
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
