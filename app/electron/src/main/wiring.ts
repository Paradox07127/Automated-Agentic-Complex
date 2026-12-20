// The pieces index.ts wires between the renderer link, agentd and the system, kept apart so the tests can drive them.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { i18n } from '../common/i18n.ts';
import { type Annotation, type AnnotationStyle, parseAnnotations } from '../common/annotations.ts';
import type { HelperY } from '../common/attention.ts';
import type { Box } from '../common/c3.ts';
import type { Config } from '../common/config.ts';
import { DEV_MODE_KEY, devModeOn } from '../common/menus.ts';
import type { StreamEvent } from '../common/page.ts';
import type { Point, Rect } from '../common/placement.ts';
import { current, settingValues } from '../common/settings.ts';
import type { NotifyMode } from '../common/stack-source.ts';
import { readWindows } from '../common/surfaces.ts';
import type { GoneReason } from './annotation-overlay.ts';
import type { HelperReply } from './helper/client.ts';
import { shellPlatform } from './platform/index.ts';

/** The Companion hello's `build`: `git` is the commit build.mjs put in, `unknown` without one. */
export function helloBuild(version: string, git: string | undefined): Record<string, string> {
  return { shell: 'electron', version, git: git || 'unknown' };
}

/** HostLink's `cursor`: the pointer, a DIP point from Electron, in C3 global points. */
export function c3Cursor(space: { fromDip(r: { x: number; y: number; width: number; height: number }): Rect; pointToC3(p: Point): Point },
  dip: { x: number; y: number }): Point {
  const r = space.fromDip({ x: dip.x, y: dip.y, width: 0, height: 0 });
  return space.pointToC3({ x: r.x, y: r.y });
}

/** A window's helper `bounds` in her window's points, `frame` being her window in C3 global points. */
export function avatarPointRect(bounds: Box, mainHeight: number, frame: Box, y: HelperY): Box {
  return { x: bounds.x - frame.x, y: y(bounds.y, bounds.h, mainHeight) - frame.y, w: bounds.w, h: bounds.h };
}

/** For a `/feed` event: an `alert` has her point at its `target` window's bounds from
 *  `windows.list`, at null without the helper, that window or her frame; every nudge is logged. */
export async function handleNudge(e: StreamEvent,
  link: { readonly avatarFrame: Box | null; sendPointAt(nudgeId: string, rect: Box | null): boolean } | null,
  helper: { request(op: string): Promise<HelperReply> } | null, place: { helperY: HelperY; mainHeight(): number },
  log: (line: string) => void): Promise<void> {
  if (e.event !== 'nudge') return;
  let n: Record<string, unknown>;
  try {
    n = JSON.parse(e.data) as Record<string, unknown>;
  } catch {
    return;
  }
  const opt = (v: unknown, type: string) => v === undefined || v === null || typeof v === type;
  // These fields or no nudge.
  if (typeof n !== 'object' || n === null || !Number.isInteger(n.seq) || typeof n.nudge_id !== 'string' || typeof n.kind !== 'string'
    || typeof n.level !== 'string' || typeof n.speak !== 'boolean' || !(opt(n.target, 'number') && (n.target == null || Number.isInteger(n.target)))
    || !opt(n.line_id, 'string') || !opt(n.gate, 'string')) return;
  let result = 'none';
  if (n.kind === 'alert') {
    let rect: Box | null = null;
    const frame = link?.avatarFrame ?? null;
    if (n.target != null && helper && frame) {
      const r = await helper.request('windows.list');
      const w = r.ok ? readWindows(r.result).find((x) => x.id === n.target) : undefined;
      if (w) rect = avatarPointRect(w.bounds, place.mainHeight(), frame, place.helperY);
    }
    const shown = rect ? [rect.x, rect.y, rect.w, rect.h].map(Math.round).join(',') : 'null';
    result = link?.sendPointAt(n.nudge_id, rect) ? `point_at rect=${shown}` : 'point_at no_avatar';
  }
  log(`NUDGE kind=${n.kind} target=${n.target ?? 'null'} speak=${n.speak} gate=${n.gate ?? 'null'} result=${result}`);
}

/** For a `/feed` event: `annotations` replaces the list her annotation overlay shows, and `point` hears the windows of
 *  that list, newest annotation first; what it drops is logged. */
export function handleAnnotations(e: StreamEvent, overlay: { set(list: Annotation[], style?: AnnotationStyle): void } | null,
  point: (windowIds: number[]) => void, log: (line: string) => void): void {
  if (e.event !== 'annotations') return;
  let body: unknown;
  try {
    body = JSON.parse(e.data);
  } catch {
    log('ANNOTATIONS unreadable body');
    return;
  }
  const { annotations, style, invalid, extra } = parseAnnotations(body);
  if (invalid > 0 || extra > 0) log(`ANNOTATIONS shown=${annotations.length} invalid=${invalid} extra=${extra}`);
  overlay?.set(annotations, style);
  point([...new Set(annotations.flatMap((a) => (a.window_id === undefined ? [] : [a.window_id])).reverse())]);
}

/** An annotation the user closed, whose window went or whose page was lost, told to agentd; a failure is only logged. */
export async function postAnnotationGone(id: string, reason: GoneReason,
  post: (path: string, body: unknown) => Promise<{ status: number }>, log: (line: string) => void): Promise<void> {
  try {
    const { status } = await post('/annotations/gone', { id, reason });
    if (status < 200 || status >= 300) log(`ANNOTATIONS gone id=${id} reason=${reason} status=${status}`);
  } catch (error) {
    log(`ANNOTATIONS gone id=${id} reason=${reason} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A press of the user's inside one of her boxes, told to agentd; a failure is only logged. */
export async function postAnnotationPressed(id: string, post: (path: string, body: unknown) => Promise<{ status: number }>,
  log: (line: string) => void): Promise<void> {
  try {
    const { status } = await post('/annotations/pressed', { id });
    if (status < 200 || status >= 300) log(`ANNOTATIONS pressed id=${id} status=${status}`);
  } catch (error) {
    log(`ANNOTATIONS pressed id=${id} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** How long the tray waits for a page to say 开发者模式 before it opens its menu with the last value read. */
const DEV_MODE_READ_MS = 300;

/** 开发者模式 as the pages saved it, read from a live page of ours (they share one localStorage). A page that does not
 *  answer in time leaves the last value read; before any read, the build's default. */
export function savedDevModeReader(o: { pages(): { isCrashed(): boolean; executeJavaScript(code: string): Promise<unknown> }[];
  wait(ms: number): Promise<void>; packaged: boolean; log(line: string): void; }): () => Promise<boolean> {
  let last: boolean | null = null;
  return async () => {
    const page = o.pages().find((p) => !p.isCrashed());
    if (page) {
      const late = Symbol('late');
      const saved = await Promise.race([page.executeJavaScript(`localStorage.getItem(${JSON.stringify(DEV_MODE_KEY)})`),
        o.wait(DEV_MODE_READ_MS).then(() => late)]).catch((e: unknown) => {
        o.log(`dev mode not read from the page: ${e instanceof Error ? e.message : String(e)}`);
        return late;
      });
      if (saved !== late) last = devModeOn(saved, o.packaged);
    }
    return last ?? devModeOn(null, o.packaged);
  };
}

/** CharacterView.current, which `desktop.onState` and the preview show; null for none. */
export function currentCharacterOf(switcher: { readonly current: string | null } | null,
  link: { readonly currentCharacter: string | null } | null, launched: string): string | null {
  return switcher?.current ?? link?.currentCharacter ?? (launched === '' ? null : launched);
}

/** config.json's `notify_*` and `system_notifications` with their defaults. While `quiet` (免打扰) a card that would
 *  sound only shows. */
export function notifySettings(s: Record<string, unknown>, quiet: boolean): { modes: Record<'done' | 'waiting' | 'error' | 'brief' | 'reminder', NotifyMode>;
  systemNotifications: boolean; } {
  const values = current(settingValues(s), null, shellPlatform()).values;
  const mode = (key: string) => (quiet && values[key] === 'sound' ? 'card' : values[key] as NotifyMode);
  return { modes: { done: mode('notify_done'), waiting: mode('notify_approval'), error: mode('notify_error'),
    brief: mode('notify_brief'), reminder: mode('notify_reminder') }, systemNotifications: values.system_notifications as boolean };
}

/** A character package installed: the running shell's config, which the renderer and agentd launch from, takes the roster
 *  config.json `fresh` now has. */
export function refreshRoster(config: Pick<Config, 'characters' | 'character'>, fresh: Pick<Config, 'characters' | 'character'>): void {
  config.characters = fresh.characters;
  // An empty library's is '' until a character is installed.
  config.character = fresh.character;
}

/** The directory agentic-complex-ui://app/ serves and the UI art beside it (null: inside it): the vite dev server's
 *  checkout, else `<dev_resources>/ui` once a deployment has it, else the packaged web-ui
 *  component's pages, else web/dist with the release profile's art. A packaged app passes a null webDist: root is then null
 *  without its web-ui. */
export function pagesRoot(o: { devWeb: string | null; webSrc: string; packaged: string | null; webDist: string | null; uiArt: string | null;
  devResources: string | null; }): { root: string | null; art: string | null } {
  if (o.devWeb !== null) return { root: o.webSrc, art: o.packaged === null ? o.uiArt : null };
  const dev = o.devResources === null ? null : join(o.devResources, 'ui');
  // dev_deploy.py stages the art into ui/.
  if (dev !== null && existsSync(dev)) return { root: dev, art: null };
  return { root: o.packaged ?? o.webDist, art: o.packaged === null ? o.uiArt : null };
}

/** The main window's page without pages to serve: why the packaged launch failed, that a packaged app lacks its web-ui, else
 *  (the repo) that web/dist is not built. */
export function webMissing(o: { bootstrapError: unknown; packaged: boolean; webDist: string }): { title: string; text: string } {
  if (o.bootstrapError !== null) {
    return { title: i18n.t('appMain:missing.bootstrapFailed'), text: o.bootstrapError instanceof Error ? o.bootstrapError.message : String(o.bootstrapError) };
  }
  if (o.packaged) return { title: i18n.t('appMain:missing.webUi'), text: i18n.t('appMain:missing.webUiText') };
  return { title: i18n.t('appMain:missing.webDist'), text: i18n.t('appMain:missing.webDistText', { path: o.webDist }) };
}
