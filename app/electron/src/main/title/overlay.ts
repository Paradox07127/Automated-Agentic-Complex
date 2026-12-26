// The title page has no bridge. Its names travel in the URL.
import type { BrowserWindow, Rectangle } from 'electron';
import type { Rect, ScreenInfo } from '../../common/placement.ts';
import type { CharacterView } from '../../common/runtime.ts';

export interface TitleOverlayOptions {
  /** `stack.html#/title`. */
  url: string;
  /** A hidden, transparent overlay window over her status level that clicks pass through and that never activates the app. */
  makeWindow(): BrowserWindow;
  toDip(r: Rect): Rectangle;
  /** The frame of the screen she stands on (`titleScreen`). */
  screen(): Rect | null;
  /** Her name, and her English name ('' without one). */
  names(id: string): { name: string; en: string };
  /** config.json `switch_title`. */
  enabled(): boolean;
  log(line: string): void;
}

/** The least time the title stays once it has shown, so a quick switch does not flash it. */
const TITLE_MIN_MS = 1200;
/** The most time the title stays from opening, so a page that never loads or a switch that hangs does not keep it up. */
export const TITLE_MAX_MS = 12000;

/** The frame of the screen with id `current` (AvatarPlacer.currentScreen), else the main screen's; null without screens. */
export function titleScreen(current: string | null, screens: readonly ScreenInfo[]): Rect | null {
  return (screens.find((s) => String(s.id) === current) ?? screens[0])?.frame ?? null;
}

export class TitleOverlay {
  private readonly o: TitleOverlayOptions;
  private win: BrowserWindow | null = null;
  private target: string | null = null;
  /** When the open title showed, in ms; null while its page loads. */
  private shownAt: number | null = null;
  private done = false;
  private readonly timers: ReturnType<typeof setTimeout>[] = [];

  constructor(options: TitleOverlayOptions) {
    this.o = options;
  }

  view(view: CharacterView): void {
    if (this.target === null) return;
    if (view.failure?.target === this.target || (!view.switching && view.current !== this.target)) return this.stop();
    if (!this.done && (!view.switching || view.shown === this.target)) {
      this.done = true;
      if (this.shownAt !== null) this.closeAfterFloor();
    }
  }

  stop(): void {
    for (const timer of this.timers.splice(0)) clearTimeout(timer);
    const win = this.win;
    this.win = null;
    this.target = null;
    if (win && !win.isDestroyed()) win.destroy();
  }

  async open(id: string): Promise<void> {
    let win: BrowserWindow | null = null;
    try {
      this.stop();
      if (!this.o.enabled()) return;
      const frame = this.o.screen();
      if (!frame) return;
      const { name, en } = this.o.names(id);
      win = this.win = this.o.makeWindow();
      this.target = id;
      this.shownAt = null;
      this.done = false;
      this.timers.push(setTimeout(() => this.stop(), TITLE_MAX_MS));
      win.setBounds(this.o.toDip(frame));
      await win.loadURL(`${this.o.url}?${new URLSearchParams({ name, ...(en ? { en } : {}) })}`);
      if (this.win !== win) return;
      if (win.isDestroyed() || !this.o.enabled()) return this.stop();
      win.showInactive();
      this.shownAt = Date.now();
      if (this.done) this.closeAfterFloor();
    } catch (e) {
      if (this.win !== win) return;
      this.o.log(`TITLE load failed: ${String(e)}`);
      this.stop();
    }
  }

  private closeAfterFloor(): void {
    const left = this.shownAt! + TITLE_MIN_MS - Date.now();
    if (left <= 0) this.stop();
    else this.timers.push(setTimeout(() => this.stop(), left));
  }
}
