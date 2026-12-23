// macOS only: Windows' privacy pages have no list to drop an app into. Frames are DIP, top-left origin.
import type { NativeImage, Rectangle } from 'electron';
import type { DragGrantKind, GrantGuideState } from '../../../../../protocol/ui-bridge/shell.mts';
import type { OpAnswer } from '../../common/op-types.ts';
import { PushSource } from '../../common/push.ts';
import { InteractiveOverlay, type OverlayOptions, type Region, within } from '../interactive-overlay.ts';
import { watch } from '../ops/events.ts';
import type { PageOps } from '../ops/context.ts';

interface GrantGuideOptions extends OverlayOptions {
  workArea(r: Rectangle): Rectangle;
  settingsWindow(): Promise<{ bounds: Rectangle; front: boolean } | null>;
  state(kind: string): Promise<GrantState>;
  owner(): Promise<{ path: string; name: string; icon: NativeImage } | null>;
  drops: boolean;
}

type GrantState = OpAnswer<'permissions.guide'>;

const FOLLOW_MS = 150;
const GRANT_MS = 1000;
/** The window is briefly gone while a pane loads. */
const GONE_MS = 2000;
const APPEAR_MS = 5000;
/** GrantRoot's LEAVE_MS with a frame's margin. */
const GRANTED_MS = 1100;
const LEAVE_MS = 560;
const DRAG_ICON = 64;

const inPage = (r: Rectangle, page: Rectangle): Region => ({ x: r.x - page.x, y: r.y - page.y, width: r.width, height: r.height });

type ListedWindow = { bounds: Rectangle; app_id?: string | null };

export async function settingsWindowFrom(
  list: (params: { layer0_only: boolean; include_titles: boolean }) => Promise<readonly ListedWindow[] | null | undefined>,
): Promise<{ bounds: Rectangle; front: boolean } | null> {
  const windows = await list({ layer0_only: true, include_titles: false });
  // Front to back; its sheets and the panel list are smaller windows.
  const at = windows?.findIndex((w) => w.app_id === 'com.apple.systempreferences' && w.bounds.width >= 320 && w.bounds.height >= 240) ?? -1;
  return at < 0 ? null : { bounds: windows![at]!.bounds, front: at === 0 };
}

export class GrantGuide extends InteractiveOverlay<GrantGuideOptions> {
  readonly states = new PushSource('state');
  private state: GrantGuideState | null = null;
  private dragPath = '';
  private dragIcon: NativeImage | null = null;
  private cover: Rectangle | null = null;
  private source: Rectangle | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private missingSince = 0;
  private reading = false;
  private finish: ((state: GrantState) => void) | null = null;

  constructor(options: Omit<GrantGuideOptions, 'toDip' | 'fromC3'>) {
    super({ ...options, toDip: (r) => ({ x: r.x, y: r.y, width: r.w, height: r.h }), fromC3: (b) => b });
  }

  get drops(): boolean { return this.o.drops; }
  get open(): boolean { return this.state !== null; }

  async begin(kind: DragGrantKind, from: Rectangle): Promise<GrantState> {
    this.stop();
    const [owner, settings] = await Promise.all([this.o.owner(), this.waitForSettings()]);
    if (!owner || !settings) return this.o.state(kind);
    this.stop();
    this.dragPath = owner.path;
    this.dragIcon = owner.icon.resize({ width: DRAG_ICON, height: DRAG_ICON });
    const cover = this.cover = this.o.workArea(settings.bounds);
    this.source = from;
    this.state = { phase: 'wait', kind, drop: this.drops, app: owner.name, icon: owner.icon.toDataURL(), anchor: inPage(settings.bounds, cover),
      from: this.fromIn(cover), shown: settings.front };
    this.states.send(this.state);
    this.show(this.window(), { x: cover.x, y: cover.y, w: cover.width, h: cover.height });
    this.timers = [setInterval(() => void this.follow(), FOLLOW_MS), setInterval(() => void this.check(), GRANT_MS)];
    return new Promise((resolve) => { this.finish = resolve; });
  }

  private async waitForSettings(): Promise<{ bounds: Rectangle; front: boolean } | null> {
    for (const until = Date.now() + APPEAR_MS; Date.now() < until; await new Promise((r) => setTimeout(r, FOLLOW_MS))) {
      const s = await this.o.settingsWindow();
      if (s) return s;
    }
    return null;
  }

  private fromIn(cover: Rectangle): Region | null {
    const s = this.source;
    return s && within(inPage(cover, cover), s.x - cover.x + s.width / 2, s.y - cover.y + s.height / 2) ? inPage(s, cover) : null;
  }

  private send(change: Partial<GrantGuideState>): void {
    if (!this.state) return;
    this.state = { ...this.state, ...change };
    this.states.send(this.state);
  }

  private async follow(): Promise<void> {
    if (!this.state || this.state.phase !== 'wait') return;
    const s = await this.o.settingsWindow();
    if (!this.state || this.state.phase !== 'wait') return;
    if (!s) {
      if (this.missingSince === 0) this.missingSince = Date.now();
      else if (Date.now() - this.missingSince > GONE_MS) this.stop();
      return this.send({ shown: false });
    }
    this.missingSince = 0;
    const area = this.o.workArea(s.bounds);
    if (this.cover && (area.x !== this.cover.x || area.y !== this.cover.y || area.width !== this.cover.width || area.height !== this.cover.height)) {
      this.cover = area;
      this.win?.setBounds(area);
    }
    const anchor = inPage(s.bounds, area), a = this.state.anchor;
    if (anchor.x !== a.x || anchor.y !== a.y || anchor.width !== a.width || anchor.height !== a.height || s.front !== this.state.shown) {
      this.send({ anchor, shown: s.front, from: this.fromIn(area) });
    }
  }

  private async check(): Promise<void> {
    if (!this.state || this.state.phase !== 'wait' || this.reading) return;
    this.reading = true;
    const now = await this.o.state(this.state.kind).finally(() => { this.reading = false; });
    if (now !== 'granted' || !this.state || this.state.phase !== 'wait') return;
    this.send({ phase: 'granted', shown: true });
    setTimeout(() => this.leave('granted'), GRANTED_MS);
  }

  private leave(result: string): void {
    if (!this.state || this.state.phase === 'leave') return;
    this.send({ phase: 'leave' });
    this.regions = [];
    this.tick();
    setTimeout(() => this.stop(result), LEAVE_MS);
  }

  protected ops(): PageOps {
    return {
      'grant.onState': watch('grant.onState', this.states),
      'grant.drag': () => {
        if (this.state?.drop && this.dragIcon) this.win?.webContents.startDrag({ file: this.dragPath, icon: this.dragIcon });
        return null;
      },
      'grant.close': () => {
        this.leave('closed');
        return null;
      },
    };
  }

  protected key(): boolean { return false; }
  protected cancel(): void { this.stop(); }
  protected end(): void { this.stop(); }

  override stop(result?: string): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    const kind = this.state?.kind, finish = this.finish;
    this.state = null;
    this.finish = null;
    this.missingSince = 0;
    this.release();
    if (!finish || kind === undefined) return;
    if (result === 'granted') finish(result);
    else void this.o.state(kind).then(finish, () => finish('unsupported'));
  }
}
