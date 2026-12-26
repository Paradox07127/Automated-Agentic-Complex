// The close-up on events: with `render_camera_auto_closeup` = `events` she comes near while the user pats her head or pinches her
// cheek, and while she says a line of her own.
import { afterSeconds } from '../../common/sleep.ts';

type CloseupEvent = 'pat' | 'pinch' | 'speech';

interface CloseupPorts {
  /** config.json `render_camera_auto_closeup`. */
  setting(): unknown;
  link: { readonly hidden: boolean; sendCloseup(on: boolean): boolean };
}

/** Seconds from the end of the last event until she goes back. */
const EXIT_DELAY = 1.5;

export class CameraCloseupDriver {
  private readonly running = new Set<CloseupEvent>();
  /** Until a link takes the `false`: a new link to the same avatar process still holds the `true`. */
  private near = false;
  private cancel = () => {};
  private readonly ports: CloseupPorts;

  constructor(ports: CloseupPorts) {
    this.ports = ports;
  }

  get holdsSpeech(): boolean { return this.running.has('speech'); }

  began(event: CloseupEvent): void {
    if (this.ports.link.hidden || this.ports.setting() !== 'events') return;
    this.running.add(event);
    this.cancel();
    if (!this.near) this.near = this.ports.link.sendCloseup(true);
  }

  ended(event: CloseupEvent): void {
    if (this.running.delete(event) && this.running.size === 0) this.cancel = afterSeconds(EXIT_DELAY, () => this.end());
  }

  /** She goes back now: the time is up, the setting changed, she hides, or her link began or ended. */
  end(): void {
    this.cancel();
    this.running.clear();
    if (this.near) this.near = !this.ports.link.sendCloseup(false);
  }
}
