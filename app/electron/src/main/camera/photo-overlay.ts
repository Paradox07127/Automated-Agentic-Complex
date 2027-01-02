// 拍照's window over the screen under her foot; Esc and a press outside its panel close it.
import { constants, mkdirSync } from 'node:fs';
import { copyFile, rm } from 'node:fs/promises';
import { basename, join, parse } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import type { Box } from '../../common/c3.ts';
import type { Point, ScreenInfo } from '../../common/placement.ts';
import { PushSource } from '../../common/push.ts';
import { InteractiveOverlay, type OverlayOptions } from '../interactive-overlay.ts';
import { watch } from '../ops/events.ts';
import type { HostLink } from '../renderer/link.ts';
import type { PageOps } from '../ops/context.ts';
import type { PhotoOverlayState, PhotoPose } from '../../../../../protocol/ui-bridge/desktop.mts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

type PhotoTarget = Pick<HostLink, 'capabilities' | 'capture' | 'on' | 'sendSetRender'>;

export interface PhotoPorts {
  link: PhotoTarget;
  poses: { list(): PhotoPose[]; current(): string | null; set(id: string | null): Promise<void> };
  /** The 拍照滤镜 she has without this page: the saved one, or that of the dance she does. */
  filter(): string;
  /** The renderer's `--agentic-complex-capture-dir`. */
  captureDir: string;
  /** Where the pictures go. */
  folder(): string;
  /** Asks for another folder; whether one was picked. */
  pickFolder(): Promise<boolean>;
  captureSaved(path: string): void;
  log(line: string): void;
}

interface PhotoOverlayOptions extends OverlayOptions, PhotoPorts {
  /** The connected displays, the main one first. */
  screens(): ScreenInfo[];
  /** Her figure in C3 global points; null while she has none. */
  figure(): Box | null;
  /** 拷贝: the picture at `path` onto the clipboard as an image; false when it does not read. */
  copyCapture(path: string): Promise<boolean>;
  revealCapture(path: string): void;
}

export class PhotoOverlayWindow extends InteractiveOverlay<PhotoOverlayOptions> {
  readonly states = new PushSource('state');
  private state: PhotoOverlayState | null = null;
  /** Her pose before this opening changed it; undefined while it has not. */
  private before: { pose?: string | null } = {};
  /** The filter picked in this opening; null while she has her own. */
  private filter: string | null = null;
  /** This opening's last picture. */
  private shot: string | null = null;
  /** The folder's window is open over this one, which waits. */
  private picking = false;
  private unlink: (() => void) | null = null;

  get open(): boolean { return this.state !== null; }

  /** False when she has no figure to stand the panel beside. */
  begin(): boolean {
    if (this.state) return true;
    const visual = this.o.figure();
    if (!visual) return false;
    const screen = this.underFoot(visual, this.o.screens());
    if (!screen) return false;
    const win = this.window();
    const v = this.visible = screen.visibleFrame;
    this.before = {};
    this.filter = null;
    this.state = { anchor: this.toPage(this.o.fromC3(visual))!, capture: this.o.link.capabilities.includes('capture'),
      poses: this.o.poses.list(), pose: this.o.poses.current(), filter: this.o.filter(), folder: this.o.folder() };
    this.shot = null;
    this.states.send(this.state);
    this.unlink = this.o.link.on((e) => {
      if (e.kind === 'lost') this.end();
      else if (e.kind === 'character') {
        if (e.event.kind !== 'failed') this.before.pose = undefined;
      } else if (e.kind === 'layers' || (e.kind === 'message' && (e.message.type === 'pose_state' || e.message.type === 'actions'))) this.posesChanged();
      // A dance with a look of its own begins or ends with that look's filter.
      else if (e.kind === 'message' && e.message.type === 'action_played') {
        if (this.filter !== null) this.setFilter(this.filter);
        else if (this.state!.filter !== this.o.filter()) this.push({ filter: this.o.filter() });
      }
    });
    this.show(win, v);
    return true;
  }

  posesChanged(): void { this.push({ poses: this.o.poses.list(), pose: this.o.poses.current() }); }

  private push(change: Partial<PhotoOverlayState>): void {
    if (this.state) this.states.send(this.state = { ...this.state, ...change });
  }

  private setFilter(id: string, done?: (refused?: string) => void): void {
    this.o.link.sendSetRender({ filter: id }, (r) => {
      done?.(r.ok ? undefined : r.reason);
      if (r.ok) return;
      this.o.log(`photo: filter ${id} refused: ${r.reason}`);
      if (this.filter !== id) return;
      this.filter = null;
      this.setFilter(this.o.filter());
      this.push({ filter: this.o.filter() });
    });
  }

  /** Puts the capture `file`, a name in the capture folder, into `folder`, under the next free name when that one is
   *  taken; it stays where it is when that fails. */
  private async store(file: string, folder: string): Promise<string> {
    const from = join(this.o.captureDir, file), { name, ext } = parse(file);
    if (folder === this.o.captureDir) return from;
    for (let n = 1; ; n++) {
      const to = join(folder, n === 1 ? file : `${name}-${n}${ext}`);
      try {
        await copyFile(from, to, constants.COPYFILE_EXCL);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
        this.o.log(`photo: ${from} not moved: ${errorText(e)}`);
        throw new BridgeFailure('failed', i18n.t('appMain:photo.notMoved', { folder: this.o.captureDir }));
      }
      await rm(from).catch((e: unknown) => this.o.log(`photo: ${from} not removed: ${errorText(e)}`));
      return to;
    }
  }

  protected ops(): PageOps {
    const opened = (): PhotoOverlayState => {
      if (!this.state) throw new BridgeFailure('failed', i18n.t('appMain:photo.ended'));
      return this.state;
    };
    const shot = (): string => {
      opened();
      if (this.shot === null) throw new BridgeFailure('failed', i18n.t('appMain:photo.noShot'));
      return this.shot;
    };
    return {
      'photo.onState': watch('photo.onState', this.states),
      'photo.pose': async ([id]) => {
        const { poses, pose } = opened();
        if (id !== null && !poses.some((p) => p.id === id)) throw new BridgeFailure('invalid_args', 'pose');
        if (this.before.pose === undefined) this.before.pose = pose;
        await this.o.poses.set(id as string | null).catch((e: unknown) => { throw new BridgeFailure('failed', errorText(e)); });
        return null;
      },
      'photo.filter': async ([id]) => {
        opened();
        if (typeof id !== 'string') throw new BridgeFailure('invalid_args', 'filter');
        this.filter = id;
        this.push({ filter: id });
        const refused = await new Promise<string | undefined>((resolve) => this.setFilter(id, resolve));
        if (refused !== undefined) throw new BridgeFailure('failed', i18n.t(refused === 'timeout' ? 'appMain:shared.timeout' : 'appMain:link.notDone'));
        return null;
      },
      'photo.folder': async () => {
        opened();
        const win = this.win!;
        this.picking = true;
        // The folder's window is under this one's level.
        win.hide();
        win.setIgnoreMouseEvents(true);
        try {
          if (await this.o.pickFolder()) this.push({ folder: this.o.folder() });
        } finally {
          this.picking = false;
          if (this.state && this.win === win) {
            win.showInactive();
            this.setClicksAgain();
          }
        }
        return null;
      },
      'photo.capture': async ([scale]) => {
        const { folder } = opened(), { before } = this;
        if (!Number.isInteger(scale) || (scale as number) < 100 || (scale as number) > 200) throw new BridgeFailure('invalid_args', 'scale');
        mkdirSync(this.o.captureDir, { recursive: true });
        const { file, width, height } = await this.o.link.capture(scale as number);
        const path = await this.store(file, folder);
        this.o.captureSaved(path);
        // Each opening has its own `before`: a slow drive can end after this page closed and another opened.
        if (this.before === before) this.shot = path;
        return { file: basename(path), width, height };
      },
      'photo.copy': async () => {
        if (!await this.o.copyCapture(shot())) throw new BridgeFailure('failed', i18n.t('appMain:photo.readFailed'));
        return null;
      },
      'photo.reveal': () => {
        this.o.revealCapture(shot());
        return null;
      },
      'photo.close': () => {
        this.end();
        return null;
      },
    };
  }

  override tick(): void {
    if (!this.picking) super.tick();
  }

  protected override pressed(at: Point): void {
    if (!this.picking) super.pressed(at);
  }

  protected cancel(): void { this.end(); }

  protected end(): void {
    this.unlink?.();
    this.unlink = null;
    const filter = this.o.filter();
    if (this.state && this.state.filter !== filter) this.setFilter(filter);
    // Also when she did not tell of the last one yet: the renderer takes them in the order sent.
    if (this.before.pose !== undefined) {
      void this.o.poses.set(this.before.pose).catch((e: unknown) => this.o.log(`photo: her pose is not back: ${errorText(e)}`));
    }
    this.before = {};
    this.state = null;
    this.shot = null;
    this.release();
  }
}
