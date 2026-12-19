// 交给她 by a drop on her: MMD files among the dropped files open the dance page's import, a motion is imported straight into
// the current character, the rest is a drop card on the desktop layer, or waits for it.
import { randomUUID } from 'node:crypto';
import { i18n } from '../../common/i18n.ts';
import { DropBacklog, type DropSplit, dropEventItems, splitMotion } from '../../common/handover.ts';
import { type DropItem, type HandedItem, mainRoute } from '../../common/stack-cards.ts';
import { danceOn, handDroppedDance, importDroppedMotion } from '../ops/character.ts';
import type { OpsContext } from '../ops/context.ts';
import type { DropEvent } from '../renderer/link.ts';

/** What a drop needs of the desktop layer: `source.addDrop` and `notice`. */
export interface DropDesktop { addDrop(items: HandedItem[], truncated: boolean): void; notice(text: string): void }

export type DroppedMotion = Pick<DropSplit, 'bgm'> & { source: string };

export interface DropPorts {
  /** Null until the desktop layer is up. */
  desktop(): DropDesktop | null;
  /** `character.importMotion`'s reply for these files (`opsMotionImport`). */
  importMotion(files: DroppedMotion): Promise<Record<string, unknown>>;
  /** Opens the dance page on a scan of these MMD files (`opsDance`); false, without opening it, while 舞蹈 is off. */
  dance(paths: string[]): boolean;
  /** The hostlink log. */
  log(line: string): void;
}

export class DropHandover {
  /** The path of each file handed to her this session, by the handle on its card; `POST /agent/scopes` reads only these
   *  and picked ones (swapHandles). */
  readonly dropped = new Map<string, string>();
  private readonly o: DropPorts;
  private readonly backlog = new DropBacklog();

  constructor(o: DropPorts) {
    this.o = o;
  }

  /** HostLink's `onDrop`. */
  drop(e: DropEvent): void {
    const split = splitMotion(dropEventItems(e.items));
    if (split.dance.length > 0 && !this.o.dance(split.dance)) this.o.desktop()?.notice(i18n.t('appMain:shared.danceOff'));
    if (split.source !== null) void this.importMotion({ source: split.source, bgm: split.bgm });
    if (split.rest.length > 0) this.add(split.rest, e.truncated, this.o.log);
  }

  /** A drop on her or the handed-over clipboard. */
  add(items: DropItem[], truncated: boolean, log: (line: string) => void): void {
    const desktop = this.o.desktop();
    if (desktop) {
      desktop.addDrop(this.handed(items), truncated);
    } else {
      this.backlog.add(items, truncated);
      log(`drop queued: desktop layer not ready count=${this.backlog.count}`);
    }
  }

  /** The desktop layer is up (webStackOverlays): the waiting drops go to it. */
  desktopReady(): void {
    const desktop = this.o.desktop();
    if (!desktop) return;
    for (const d of this.backlog.drain()) desktop.addDrop(this.handed(d.items), d.truncated);
  }

  /** `items` with a handle recorded for each file. */
  private handed(items: DropItem[]): HandedItem[] {
    return items.map((i) => {
      if (i.kind !== 'file') return i;
      const handle = randomUUID().toUpperCase();
      this.dropped.set(handle, i.path);
      return { ...i, handle };
    });
  }

  private async importMotion(files: DroppedMotion): Promise<void> {
    const reply = await this.o.importMotion(files);
    if (reply.ok === true) this.o.desktop()?.notice(i18n.t('appMain:drop.motionImported', { title: String((reply.action as { title?: unknown }).title) }));
    else if (reply.reason !== 'cancelled') this.o.desktop()?.notice(i18n.t('appMain:drop.importFailed', { detail: String(reply.detail) }));
  }
}

/** Opens the main window on the dance page, whose `mmd.scan` of the `drop` token scans these files as if picked there; while 舞蹈
 *  is off it keeps nothing and opens nothing. */
export function opsDance(ctx: OpsContext, openMain: (route: string) => void): DropPorts['dance'] {
  return (paths) => {
    if (!danceOn(ctx)) return false;
    openMain(mainRoute('/character', [['pane', 'mmd'], ['drop', handDroppedDance(ctx, paths)]]));
    return true;
  };
}

/** Imports a dropped motion file as the motion panel does. */
export function opsMotionImport(ctx: OpsContext): DropPorts['importMotion'] {
  return (files) => importDroppedMotion(ctx, files);
}
