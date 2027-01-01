// The overlay windows over the desktop: 调整全身 / 调整半身, 拍照, her annotations, 桌面打牌, the dance player's strip and lyrics, the downloads, the dragon that looks in, 射流无人机 and 拖进系统设置.
import { app, type BrowserWindow, clipboard, ClipboardItem, nativeImage, type Rectangle, screen, shell } from 'electron';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Annotation } from '../common/annotations.ts';
import type { Handler } from '../common/bridge.ts';
import type { Box } from '../common/c3.ts';
import type { AgentdApi } from '../common/c6.ts';
import type { HelperOp } from '../common/ops.generated.ts';
import type { PageSession } from '../common/page.ts';
import type { ScreenInfo } from '../common/placement.ts';
import type { HelperPort } from '../common/push-to-talk.ts';
import { ORIGIN } from '../common/ui.ts';
import { AnnotationOverlayWindow, type GoneReason } from './annotation-overlay.ts';
import { type CameraTarget, CameraOverlayWindow } from './camera/overlay.ts';
import { PhotoOverlayWindow, type PhotoPorts } from './camera/photo-overlay.ts';
import { CardsOverlayWindow } from './cards-overlay.ts';
import { DanceOverlayWindow } from './dance-overlay.ts';
import { DownloadsOverlayWindow } from './downloads-overlay.ts';
import { GrantGuide, settingsWindowFrom } from './grant/guide.ts';
import type { OverlayOptions } from './interactive-overlay.ts';
import { readGrant } from './ops/permissions.ts';
import { type Overlay, privacyListsTakeDrops, traits } from './platform/index.ts';
import type { LiveStream } from './stream/live.ts';
import { VisitorOverlayWindow } from './visitor-overlay.ts';
import { WaterOverlayWindow, type WaterPorts } from './water-overlay.ts';
import { matchPage } from './stream/page-surface.ts';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';

interface OverlaysOptions extends Pick<Required<OverlayOptions>, 'toDip' | 'fromC3' | 'register' | 'unregister'> {
  makeWindow(level: Overlay): BrowserWindow;
  /** The stack surface's ops. */
  ops(): ReadonlyMap<string, Handler<PageSession>>;
  /** The user's mouse presses anywhere, in C3 global points. */
  mouseDowns: NonNullable<OverlayOptions['presses']>;
  through(): boolean;
  screens(): ScreenInfo[];
  figure(): Box | null;
}

export class Overlays {
  photo: PhotoOverlayWindow | null = null;
  annotation: AnnotationOverlayWindow | null = null;
  cards: CardsOverlayWindow | null = null;
  dance: DanceOverlayWindow | null = null;
  downloads: DownloadsOverlayWindow | null = null;
  visitor: VisitorOverlayWindow | null = null;
  water: WaterOverlayWindow | null = null;
  grant: GrantGuide | null = null;
  private camera: CameraOverlayWindow | null = null;
  private readonly o: OverlaysOptions;

  constructor(options: OverlaysOptions) {
    this.o = options;
  }

  /** `own` over the ports every overlay takes. */
  private ports<T extends object>(name: string, level: Overlay, own: T) {
    const { ops, makeWindow } = this.o;
    return Object.assign({
      ...this.o, url: `${ORIGIN}/stack.html#/${name}`, makeWindow: () => makeWindow(level), cursor: () => screen.getCursorScreenPoint(),
      get baseOps() { return ops(); },
    }, own);
  }

  makeCamera(camera: CameraTarget): CameraOverlayWindow {
    return this.camera = new CameraOverlayWindow(this.ports('camera', 'camera', { presses: this.o.mouseDowns, camera }));
  }

  start(p: { photo: PhotoPorts; live(): LiveStream | null; helper: HelperPort;
    acting(targets: Rectangle[]): void; ownPids(): readonly number[]; dance: { enabled(): boolean; bar(): boolean; onHer(): boolean; volume(): number; setVolume(volume: number): void }; downloads: { quiet(): boolean; cancel(id: string): Promise<void>; close(): void; openMain(route: string): void }; visitor: { welcome(): boolean }; water: WaterPorts; agentd: Pick<AgentdApi, 'request'>; log(line: string): void }): void {
    const presses = this.o.mouseDowns;
    this.photo = new PhotoOverlayWindow(this.ports('photo', 'camera', {
      ...p.photo, presses,
      copyCapture: async (path: string) => {
        let png: Buffer;
        try {
          png = await readFile(path);
        } catch {
          return false;
        }
        await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }) })]);
        return true;
      },
      revealCapture: (path: string) => shell.showItemInFolder(path),
    }));
    // A press outside the close buttons belongs to the app under them; one inside a box is also told to agentd.
    const tell = (event: 'gone' | 'pressed', body: object, text: string) => {
      void p.agentd.request('POST', `/annotations/${event}`, body).then(({ status }) => {
        if (status < 200 || status >= 300) p.log(`ANNOTATIONS ${event} ${text} status=${status}`);
      }, (e: unknown) => p.log(`ANNOTATIONS ${event} ${text} failed: ${errorText(e)}`));
    };
    this.annotation = new AnnotationOverlayWindow(this.ports('annotate', 'annotate', {
      matchPage: (list: Annotation[], previous: Annotation[]) => matchPage(list, previous, p.live()?.pageSurface() ?? null, nativeImage, at => p.live()?.takeLayout(at)),
      makeWindow: () => {
        const win = this.o.makeWindow('annotate');
        win.setContentProtection(true);
        return win;
      },
      helper: p.helper, helperY: traits().helperY, mainHeight: () => screen.getPrimaryDisplay().bounds.height,
      onGone: (id: string, reason: GoneReason) => tell('gone', { id, reason }, `id=${id} reason=${reason}`),
      onPressed: (id: string) => tell('pressed', { id }, `id=${id}`),
      acting: p.acting, ownPids: p.ownPids,
    }));
    this.cards = new CardsOverlayWindow(this.ports('cards', 'cards', {}));
    this.dance = new DanceOverlayWindow(this.ports('dance', 'camera', p.dance));
    this.downloads = new DownloadsOverlayWindow(this.ports('downloads', 'downloads', p.downloads));
    this.visitor = new VisitorOverlayWindow(this.ports('visitor', 'visitor', p.visitor));
    this.water = new WaterOverlayWindow(this.ports('water', 'camera', p.water));
  }

  startGrant(helper: HelperPort, log: (line: string) => void): void {
    const ask = async <K extends HelperOp>(op: K, params: Record<string, unknown> = {}) => {
      const r = await helper.request(op, params);
      return r.ok ? r.result : null;
    };
    this.grant = new GrantGuide(this.ports('grant', 'camera', {
      workArea: (r: Rectangle) => screen.getDisplayMatching(r).workArea,
      settingsWindow: () => settingsWindowFrom(async (params) => (await ask('windows.list', params))?.windows),
      state: (kind: Parameters<typeof readGrant>[1]) => readGrant({ helper, log }, kind),
      owner: async () => {
        const path = (await ask('permissions.owner'))?.app;
        if (typeof path !== 'string') return null;
        const icon = await nativeImage.createThumbnailFromPath(path, { width: 128, height: 128 }).catch(() => app.getFileIcon(path, { size: 'normal' }));
        return { path, name: basename(path, '.app'), icon };
      },
      drops: privacyListsTakeDrops(process.getSystemVersion()),
    }));
  }

  private get all() { return [this.camera, this.photo, this.annotation, this.cards, this.dance, this.downloads, this.visitor, this.water, this.grant]; }

  setClicksAgain(): void {
    for (const overlay of this.all) overlay?.setClicksAgain();
  }

  stop(): void {
    for (const overlay of this.all) overlay?.stop();
  }
}
