// 交给她 by a drop on her: a package or a model among the dropped files opens the character page's import, MMD files the dance
// page's, a motion is imported straight into the current character, the rest is a drop card on the desktop layer, or waits for it.
import { randomUUID } from 'node:crypto';
import { i18n } from '../../common/i18n.ts';
import { DropBacklog, type DropSplit, dropEventItems, splitMotion } from '../../common/handover.ts';
import { CHARACTER_DROP_EXTENSIONS, extensionOf } from '../../common/imports.ts';
import { type DropItem, type HandedItem, mainRoute } from '../../common/stack-cards.ts';
import { danceOn, handDroppedDance, handDroppedImport } from '../ops/character.ts';
import type { OpsContext } from '../ops/context.ts';
import type { DropEvent } from '../renderer/link.ts';

/** What a drop needs of the desktop layer: `source.addDrop` and `notice`. */
interface DropDesktop { addDrop(items: HandedItem[], truncated: boolean): void; notice(text: string): void }

type DroppedMotion = Pick<DropSplit, 'bgm'> & { source: string };

export interface DropPorts {
  /** Null until the desktop layer is up. */
  desktop(): DropDesktop | null;
  /** `character.importMotion`'s reply for these files (ops/character.ts importDroppedMotion). */
  importMotion(files: DroppedMotion): Promise<Record<string, unknown>>;
  /** Opens the page that imports these files (`opsDance`); false, without opening it, for a dance while 舞蹈 is off. */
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
    if (split.character.length > 0) this.o.dance(split.character);
    if (split.dance.length > 0 && !this.o.dance(split.dance)) this.o.desktop()?.notice(i18n.t('appMain:shared.danceOff'));
    if (split.source !== null) void this.importMotion({ source: split.source, bgm: split.bgm });
    if (split.rest.length > 0) this.add(split.rest, e.truncated);
  }

  private add(items: DropItem[], truncated: boolean): void {
    const desktop = this.o.desktop();
    if (desktop) {
      desktop.addDrop(this.handed(items), truncated);
    } else {
      this.backlog.add(items, truncated);
      this.o.log(`drop queued: desktop layer not ready count=${this.backlog.count}`);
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

/** Opens the main window on the character page, whose `character.import` of the `import` token inspects these files as if picked there;
 *  for MMD files alone on the dance page, whose `mmd.scan` of the `drop` token scans them, while 舞蹈 is off it keeps nothing and
 *  opens nothing. */
export function opsDance(ctx: OpsContext, openMain: (route: string) => void): DropPorts['dance'] {
  return (paths) => {
    if (paths.some((path) => CHARACTER_DROP_EXTENSIONS.includes(extensionOf(path)))) {
      openMain(mainRoute('/character', [['import', handDroppedImport(ctx, paths)]]));
      return true;
    }
    if (!danceOn(ctx)) return false;
    openMain(mainRoute('/character', [['pane', 'mmd'], ['drop', handDroppedDance(ctx, paths)]]));
    return true;
  };
}
