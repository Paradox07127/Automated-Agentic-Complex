import { randomUUID } from 'node:crypto';
import { i18n } from '../../common/i18n.ts';
import { type DropSplit, dropEventItems, splitMotion } from '../../common/handover.ts';
import { CHARACTER_DROP_EXTENSIONS, extensionOf } from '../../common/imports.ts';
import { type DropItem, type HandedItem, mainRoute } from '../../common/stack-cards.ts';
import { danceOn } from '../dances.ts';
import { handDroppedDance, handDroppedImport } from '../ops/character.ts';
import type { OpsContext } from '../ops/context.ts';
import type { DropEvent } from '../renderer/link.ts';

/** Items a drop on her holds at most (`HC_DROP_MAX_ITEMS`). */
const MAX_ITEMS = 16;

interface DropDesktop { addDrop(items: HandedItem[], truncated: boolean): void; notice(text: string, receipt?: boolean): void }

type DroppedMotion = Pick<DropSplit, 'bgm'> & { source: string };

interface DropPorts {
  desktop(): DropDesktop | null;
  importMotion(files: DroppedMotion): Promise<Record<string, unknown>>;
  dance(paths: string[]): boolean;
}

export class DropHandover {
  /** By the handle on its card; `POST /agent/scopes` reads only these and picked ones. */
  readonly dropped = new Map<string, string>();
  private readonly o: DropPorts;
  /** Drops from before the desktop panels came up. */
  private waiting: { items: DropItem[]; truncated: boolean }[] = [];

  constructor(o: DropPorts) {
    this.o = o;
  }

  /** Files let go on the talk window; `opens` is whether her engine opens files. */
  files(paths: string[], opens: boolean): boolean {
    return this.drop({ items: paths.slice(0, MAX_ITEMS).map((path) => ({ kind: 'file', path })), truncated: paths.length > MAX_ITEMS }, opens);
  }

  /** False when it left items that are for her to read, without `opens`. */
  drop(e: Pick<DropEvent, 'items' | 'truncated'>, opens = true): boolean {
    const split = splitMotion(dropEventItems(e.items));
    if (split.character.length > 0) this.o.dance(split.character);
    if (split.dance.length > 0 && !this.o.dance(split.dance)) this.o.desktop()?.notice(i18n.t('appMain:shared.danceOff'));
    if (split.source !== null) void this.importMotion({ source: split.source, bgm: split.bgm });
    if (split.rest.length === 0) return true;
    if (opens) this.add(split.rest, e.truncated);
    return opens;
  }

  private add(items: DropItem[], truncated: boolean): void {
    const desktop = this.o.desktop();
    if (desktop) desktop.addDrop(this.handed(items), truncated);
    else this.waiting.push({ items, truncated });
  }

  desktopReady(): void {
    for (const { items, truncated } of this.waiting.splice(0)) this.add(items, truncated);
  }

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
    if (reply.ok === true) {
      const actions = reply.actions as { title: string }[], failed = reply.failed as { title: string }[];
      const done = actions.length === 1 ? i18n.t('appMain:drop.motionImported', { title: actions[0]!.title }) : i18n.t('appMain:drop.motionsImported', { count: actions.length });
      this.o.desktop()?.notice(failed.length === 0 ? done : i18n.t('appMain:drop.someFailed', { done, names: failed.map((f) => f.title).join(i18n.t('appCommon:listSeparator')) }), true);
    } else if (reply.reason !== 'cancelled') this.o.desktop()?.notice(i18n.t('appMain:drop.importFailed', { detail: String(reply.detail) }));
  }
}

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
