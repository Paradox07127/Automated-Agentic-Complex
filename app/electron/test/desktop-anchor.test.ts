// When her follow phase (src/common/desktop-anchor.ts) is docked offscreen.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type AnchorInput, AnchorTracker, placementBox } from '../src/common/desktop-anchor.ts';
import { DesktopFollow } from '../src/common/desktop-follow.ts';
import type { Rect, ScreenInfo } from '../src/common/placement.ts';

const r = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });
const display: ScreenInfo = { id: 1, frame: r(0, 0, 1920, 1080), visibleFrame: r(0, 0, 1920, 1055) };
const at = (tracker: AnchorTracker, input: Partial<AnchorInput>) => tracker.update({ body: null, bodyAt: null, hidden: false,
  frontFullscreen: false, dragging: false, now: 0, screens: [display], placement: null, figure: 'si/default', visual: null, ...input });

test('her feet on the screen keep her on it though a bad visual sample lifts her head above its top', () => {
  const s = at(new AnchorTracker(), { body: r(1400, 40, 470, 700), bodyAt: 0, placement: placementBox(1630, 33, 1), visual: r(1400, 9, 500, 1200) });
  assert.ok(s.head && s.head.y >= 1080, `head ${JSON.stringify(s.head)}`);
  assert.equal(s.phase, 'settled');
  assert.equal(s.screen?.id, 1);
});

test('with neither her head nor her feet on a screen she is offscreen', () => {
  const s = at(new AnchorTracker(), { body: r(2400, 40, 470, 700), bodyAt: 0, placement: placementBox(2630, 33, 1) });
  assert.deepEqual(s.phase, { docked: 'offscreen' });
});

test('docking offscreen logs her head, her feet and the screens once', () => {
  const lines: string[] = [];
  const f = new DesktopFollow({}, (l) => lines.push(l));
  const input: AnchorInput = { body: r(2400, 40, 470, 700), bodyAt: 0, hidden: false, frontFullscreen: false, dragging: false, now: 0,
    screens: [display], placement: placementBox(2630, 33, 1), figure: 'si/default', visual: null };
  f.tick(input, { x: 0, y: 0 });
  f.tick({ ...input, bodyAt: 0.1, now: 0.1 }, { x: 0, y: 0 });
  assert.deepEqual(lines.filter((l) => l.startsWith('desk: anchor')), ['desk: anchor docked(offscreen) head 2630,740 feet 2630,33 screens 0,0 1920x1080']);
});
