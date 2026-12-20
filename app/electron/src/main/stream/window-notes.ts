// Keep window-local notes through a verified translation. Neither this proof nor any
// of its metadata is a grant to read another window or to issue an input.
import { decodeRect, mayBePrivate, type Rect } from '../../common/attention.ts';
import { contains, overlaps } from '../../common/capture.ts';
import { decodeApps } from '../../common/computer-control.ts';
import { decodeWindows } from '../../common/screen-context.ts';
import type { LiveStreamPorts } from './live.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';

export interface WindowImage { seq: number; pid: number; windowId: number; bounds: Rect; jpeg: string }

export function sameBounds(a: Rect, b: Rect) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

// No document text, selection, tab or editable field may be inferred from an absent caret.
const UNSELECTABLE = new Set(['AXButton', 'AXCheckBox', 'AXRadioButton', 'AXSwitch', 'AXMenuButton']);

async function identity(p: LiveStreamPorts, view: WindowImage) {
  const { pid, windowId, bounds } = view;
  const screen = p.windowScreen?.(bounds);
  if (!screen || p.paused() || p.panelFocused?.()) return null;
  const [app, list, active] = await Promise.all([
    p.helper.request('apps.running', { pid }), p.helper.request('windows.list', { include_titles: true }),
    p.helper.request('ax.focused'),
  ]);
  if (!app.ok || !list.ok || !active.ok || !Array.isArray(list.result.windows)) return null;
  const process = decodeApps(app.result).filter(a => a.pid === pid);
  if (process.length !== 1 || !process[0].launchedAt || !process[0].appId || mayBePrivate(process[0].appId)) return null;
  const windows = decodeWindows(list.result);
  if (windows.length !== list.result.windows.length) return null;
  const i = windows.findIndex(w => w.pid === pid && w.windowId === windowId);
  if (i < 0 || !windows[i].title || !sameBounds(windows[i].bounds, bounds) ||
      windows.slice(0, i).some(w => !p.ownPids().includes(w.pid) && overlaps(w.bounds, bounds))) return null;
  const focus = asObject(active.result.focus), rect = decodeRect(focus?.frame);
  if (!focus || focus.pid !== pid || focus.editable !== false || focus.caret !== null || !rect || !contains(bounds, rect)
      || typeof focus.element_key !== 'string' || !focus.element_key || typeof focus.role !== 'string' ||
      !UNSELECTABLE.has(focus.role)) return null;
  return JSON.stringify([screen, process[0].appId, process[0].launchedAt, windows[i].title,
    focus.element_key, focus.role, rect.x - bounds.x, rect.y - bounds.y, rect.width, rect.height]);
}

export class WindowNotes {
  private readonly ports: LiveStreamPorts;
  private anchor: { view: WindowImage; proof: Promise<string | null> } | null = null;
  constructor(ports: LiveStreamPorts) { this.ports = ports; }

  seen(view: WindowImage | null) {
    if (!view) this.anchor = null;
    else if (!this.anchor || this.anchor.view.seq !== view.seq) {
      this.anchor = { view, proof: identity(this.ports, view).catch(() => null) };
    }
  }

  has(view: WindowImage) { return this.anchor?.view === view; }

  async movedFrom(next: WindowImage): Promise<number | null> {
    const anchor = this.anchor;
    if (!anchor) return null;
    const { view } = anchor;
    if (view.pid !== next.pid || view.windowId !== next.windowId || view.jpeg !== next.jpeg ||
        view.bounds.width !== next.bounds.width || view.bounds.height !== next.bounds.height ||
        sameBounds(view.bounds, next.bounds)) return null;
    const proof = await anchor.proof;
    if (!proof || this.anchor !== anchor || this.ports.paused()) return null;
    const fresh = await identity(this.ports, next).catch(() => null);
    return this.anchor === anchor && proof === fresh ? view.seq : null;
  }
}
