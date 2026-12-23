// The conversation close-up: with `render_camera_auto_closeup` = `session` she comes near while the main window's sessions page
// stays shown, and goes back once it stays hidden.
import { afterSeconds } from '../../common/sleep.ts';

interface CloseupPorts {
  /** config.json `render_camera_auto_closeup`. */
  setting(): unknown;
  link: { readonly connected: boolean; readonly capabilities: string[]; sendCloseup(on: boolean): boolean };
  /** Tells one avatar process's connections from the next's. */
  avatarPid(): number | null | undefined;
}

/** Seconds the page has to stay shown or hidden. */
const ENTER_DELAY = 0.8, EXIT_DELAY = 3;

export class CameraCloseupDriver {
  private visible = false;
  private changedAt = -Infinity;
  /** `visible` after the delays. */
  private wanted = false;
  /** The last value a link took; a new link to the same avatar process may still hold a `true`. */
  private sentOn = false;
  private sentPid: number | null = null;
  private cancel = () => {};
  private readonly ports: CloseupPorts;

  constructor(ports: CloseupPorts) {
    this.ports = ports;
  }

  panel(visible: boolean): void {
    this.visible = visible;
    this.changedAt = performance.now() / 1000;
    this.refresh();
  }

  stop(): void { this.cancel(); }

  /** After a link hello or loss, or a change of the setting. */
  refresh(): void {
    this.stop();
    const { link } = this.ports;
    const wait = this.changedAt + (this.visible ? ENTER_DELAY : EXIT_DELAY) - performance.now() / 1000;
    if (wait <= 0) this.wanted = this.visible;
    // The next hello refreshes.
    if (!link.connected) return;
    const pid = this.ports.avatarPid() ?? 0, target = this.wanted && this.ports.setting() === 'session';
    if ((target !== this.sentOn || (target && pid !== this.sentPid)) && link.capabilities.includes('camera_free') && link.sendCloseup(target)) {
      this.sentOn = target;
      this.sentPid = pid;
    }
    // agentd can turn the setting off without a refresh: a held close-up reads it every second.
    const pending = this.visible !== this.wanted;
    if (pending || this.sentOn) this.cancel = afterSeconds(pending ? Math.min(1, wait) : 1, () => this.refresh());
  }
}

/** What of a BrowserWindow the sessions watch reads. */
export interface SessionsWindow {
  isVisible(): boolean;
  isMinimized(): boolean;
  on(event: 'show' | 'hide' | 'minimize' | 'restore' | 'closed', listener: () => void): unknown;
  webContents: { getURL(): string; on(event: 'did-navigate' | 'did-navigate-in-page', listener: () => void): unknown };
}

/** `shown` gets each change of whether `win` shows the sessions page: 今天 on its running sessions or on a selected session or task. */
export function watchSessionsShown(win: SessionsWindow, shown: (visible: boolean) => void): void {
  let last = false;
  const report = (closed: boolean) => {
    const route = closed || !win.isVisible() || win.isMinimized() ? '' : URL.parse(win.webContents.getURL())?.hash.slice(1) ?? '';
    const { pathname, searchParams } = new URL(route, 'http://page');
    const now = pathname === '/overview' && (searchParams.get('focus') === 'running' || !!searchParams.get('sel'));
    if (now === last) return;
    last = now;
    shown(now);
  };
  for (const event of ['show', 'hide', 'minimize', 'restore'] as const) win.on(event, () => report(false));
  win.on('closed', () => report(true));
  for (const event of ['did-navigate', 'did-navigate-in-page'] as const) win.webContents.on(event, () => report(false));
}
