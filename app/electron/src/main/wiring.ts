// The pieces index.ts wires between the renderer link, agentd and the system.
import { type Annotation, type FeedAnnotations, readAnnotations } from '../common/annotations.ts';
import type { HelperY } from '../common/attention.ts';
import type { Box } from '../common/c3.ts';
import type { StreamEvent } from '../common/page.ts';
import { readWindows } from '../common/surfaces.ts';
import type { HelperPort } from '../common/push-to-talk.ts';
import type { AnnotationStyle } from '../../../../protocol/ui-bridge/annotations.mts';

/** For a `/feed` event: a `nudge` has her point at its `target` window's bounds from `windows.list`, at null without the
 *  helper, that window or her frame; it is logged. */
export async function handleNudge(e: StreamEvent,
  link: { readonly avatarFrame: Box | null; sendPointAt(nudgeId: string, rect: Box | null): boolean },
  helper: HelperPort, place: { helperY: HelperY; mainHeight(): number },
  log: (line: string) => void): Promise<void> {
  if (e.event !== 'nudge') return;
  const n = JSON.parse(e.data) as { nudge_id: string; target: number };
  let rect: Box | null = null;
  const frame = link.avatarFrame;
  if (frame) {
    const r = await helper.request('windows.list');
    const w = r.ok ? readWindows(r.result).find((x) => x.id === n.target) : undefined;
    // In her window's points.
    if (w) rect = { ...w.bounds, x: w.bounds.x - frame.x, y: place.helperY(w.bounds.y, w.bounds.h, place.mainHeight()) - frame.y };
  }
  const shown = rect ? [rect.x, rect.y, rect.w, rect.h].map(Math.round).join(',') : 'null';
  log(`NUDGE target=${n.target} result=${link.sendPointAt(n.nudge_id, rect) ? `point_at rect=${shown}` : 'point_at no_avatar'}`);
}

/** For a `/feed` event: `annotations` replaces the list her annotation overlay shows, and `point` hears the windows of
 *  that list, newest annotation first; a list cut short is logged. */
export function handleAnnotations(e: StreamEvent, overlay: { set(list: Annotation[], style?: AnnotationStyle): void } | null,
  point: (windowIds: number[]) => void, log: (line: string) => void): void {
  if (e.event !== 'annotations') return;
  const body = JSON.parse(e.data) as FeedAnnotations, { annotations, extra } = readAnnotations(body);
  if (extra > 0) log(`ANNOTATIONS shown=${annotations.length} extra=${extra}`);
  overlay?.set(annotations, body.style);
  point([...new Set(annotations.flatMap((a) => (a.window_id === undefined ? [] : [a.window_id])).reverse())]);
}

/** For a `/feed` event: `settings_changed` tells open pages and shell listeners which settings agentd keeps itself changed. */
export function handleSettingsChanged(e: StreamEvent, changed: (keys: string[]) => void): void {
  if (e.event !== 'settings_changed') return;
  const { keys } = JSON.parse(e.data) as { keys: string[] };
  if (keys.length > 0) changed(keys);
}

/** CharacterView.current, which `desktop.onState` and the preview show; null for none. */
export function currentCharacterOf(switcher: { readonly current: string | null },
  link: { readonly currentCharacter: string | null }, launched: string): string | null {
  return switcher.current ?? link.currentCharacter ?? (launched === '' ? null : launched);
}

/** The directory agentic-complex-ui://app/ serves and the UI art beside it (null: inside it): the vite dev server's
 *  checkout, else the packaged web-ui component's pages, else web/dist with the release profile's art. A packaged app passes a
 *  null webDist: root is then null without its web-ui. */
export function pagesRoot(o: { devWeb: string | null; webSrc: string; packaged: string | null; webDist: string | null; uiArt: string | null; }): { root: string | null; art: string | null } {
  if (o.devWeb !== null) return { root: o.webSrc, art: o.packaged === null ? o.uiArt : null };
  return { root: o.packaged ?? o.webDist, art: o.packaged === null ? o.uiArt : null };
}
