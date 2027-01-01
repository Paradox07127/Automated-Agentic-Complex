import { useEffect, useRef, useState } from 'react';
import { PREVIEW_LAYER } from '../../../../protocol/ui-bridge/shell.mts';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';
import { getBridge, type PreviewView } from '../../bridge';
import { clampZoom } from '../../ui/canvas';
import { TILT_MAX } from '../../features/character/ViewCube';

/** Degrees per device pixel of drag, on her yaw and on her pitch. */
const TURN_PER_PX = 0.5;
/** A wheel scales the zoom by exp(deltaY × this); a pinch (Chromium's wheel with `ctrlKey`) by exp(deltaY × PINCH_PER_PX). */
const ZOOM_PER_PX = 0.0015;
const PINCH_PER_PX = 0.01;
/** Pixels a line of a line-mode wheel counts. */
const LINE_PX = 33;

interface Camera {
  turn: number;
  tilt: number;
  zoom: number;
  pan: [number, number];
  /** Through the camera that follows her, not the one the dance has. */
  free?: true;
}

const home = (): Camera => ({ turn: 0, tilt: 0, zoom: 1, pan: [0, 0] });
const atHome = (c: Camera) => c.turn === 0 && c.tilt === 0 && c.zoom === 1 && c.pan[0] === 0 && c.pan[1] === 0 && !c.free;
const send = (v: PreviewView) => void getBridge().avatar.preview.view(v).catch((e: unknown) => console.error('preview view failed', e));
/** A drag of (dx, dy) CSS px on her: dragging down raises the camera. */
const spun = (c: Camera, dx: number, dy: number) => {
  c.turn += TURN_PER_PX * dx * devicePixelRatio;
  c.tilt = clamp(c.tilt + TURN_PER_PX * dy * devicePixelRatio, -TILT_MAX, TILT_MAX);
};

/** Where `stage` sits in the page's preview layer, as x, y, w, h shares of it inside 0–1; the whole rect without a layer. */
function stageFrame(stage: Element): [number, number, number, number] {
  const layer = document.querySelector(PREVIEW_LAYER);
  const l = layer?.getBoundingClientRect();
  if (!l || l.width <= 0 || l.height <= 0) return [0, 0, 1, 1];
  const s = stage.getBoundingClientRect();
  const x = clamp((s.left - l.left) / l.width, 0, 1);
  const y = clamp((s.top - l.top) / l.height, 0, 1);
  return [x, y, clamp(s.width / l.width, 0, 1 - x), clamp(s.height / l.height, 0, 1 - y)];
}

/** Sends `camera`, the stage's place in the preview layer and, with a `room`, the share of her side view its camera shows to the
 *  shell as the view, at most once a frame and only when it changed. They follow the stage's size, the window's and the
 *  transitions of the stage and the room; `stop` gives the whole layer back. */
function followStage(stage: HTMLElement, camera: () => Camera = home, room: Element | null = null) {
  let frame = 0;
  let sent = '';
  // The properties in transition: the view follows them every frame until they end.
  const moving = new Set<string>();
  const flush = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    if (moving.size > 0) schedule();
    const v: PreviewView = { ...camera(), frame: stageFrame(stage), ...(room && { silhouette: 1 - Number(getComputedStyle(room).getPropertyValue('--room-close-now')) }) };
    const key = JSON.stringify(v);
    if (key === sent) return;
    sent = key;
    send(v);
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(flush);
  };
  const run = (e: TransitionEvent) => {
    if (e.target !== e.currentTarget) return;
    if (e.type === 'transitionrun') moving.add(e.propertyName);
    else moving.delete(e.propertyName);
    schedule();
  };
  flush();
  const listening = new AbortController();
  const { signal } = listening;
  for (const type of ['transitionrun', 'transitionend', 'transitioncancel'] as const) {
    stage.addEventListener(type, run, { signal });
    room?.addEventListener(type, run as EventListener, { signal });
  }
  window.addEventListener('resize', schedule, { signal });
  const ro = new ResizeObserver(schedule);
  ro.observe(stage);
  const layer = document.querySelector(PREVIEW_LAYER);
  if (layer) ro.observe(layer);
  const stop = () => {
    listening.abort();
    ro.disconnect();
    cancelAnimationFrame(frame);
    send({ ...home(), frame: [0, 0, 1, 1] });
  };
  return { flush, schedule, stop };
}

/** `subject`: what the camera looks at; another one starts from the front again. */
export function useInspect(grip: HTMLElement | null, stage: HTMLElement | null, subject: string) {
  const [moved, setMoved] = useState(false);
  const [look, setLook] = useState({ turn: 0, tilt: 0 });
  const camera = useRef(home());
  const reset = useRef(() => {});
  const update = useRef(() => {});
  useEffect(() => reset.current(), [subject]);
  useEffect(() => {
    if (!grip || !stage) return;
    let drag: { id: number; x: number; y: number; pan: boolean } | null = null;
    const { flush, schedule, stop } = followStage(stage, () => camera.current, document.querySelector('[data-training-room]:not([data-page-exit] *)'));
    const changed = () => {
      setMoved(!atHome(camera.current));
      setLook({ turn: camera.current.turn, tilt: camera.current.tilt });
      schedule();
    };
    update.current = changed;
    reset.current = () => {
      camera.current = home();
      setMoved(false);
      setLook({ turn: 0, tilt: 0 });
      flush();
    };
    // The first pointer down drags until it is released, on the grip or past it; another finger meanwhile does nothing.
    const down = (e: PointerEvent) => {
      if (drag || e.button > 2) return;
      e.preventDefault();
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, pan: e.button !== 0 || e.shiftKey };
      grip.setPointerCapture(e.pointerId);
      grip.dataset.grabbing = '';
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== drag?.id) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (dx === 0 && dy === 0) return;
      drag.x = e.clientX;
      drag.y = e.clientY;
      const c = camera.current;
      if (drag.pan) {
        // The point under the pointer stays under it: a stage width of drag is `zoom` fit widths.
        const s = stage.getBoundingClientRect();
        if (s.width <= 0 || s.height <= 0) return;
        c.pan = [c.pan[0] - (dx / s.width) * c.zoom, c.pan[1] - (dy / s.height) * c.zoom];
      } else {
        spun(c, dx, dy);
      }
      changed();
    };
    const up = (e: PointerEvent) => {
      if (e.pointerId !== drag?.id) return;
      drag = null;
      delete grip.dataset.grabbing;
    };
    // Zoom at the pointer: with q its offset from the stage's centre in stage sizes, the fit point under it stays.
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const dy = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * LINE_PX : e.deltaY;
      const c = camera.current;
      const zoom = clampZoom(c.zoom * Math.exp(dy * (e.ctrlKey ? PINCH_PER_PX : ZOOM_PER_PX)));
      const s = stage.getBoundingClientRect();
      if (s.width > 0 && s.height > 0) {
        const q = [(e.clientX - s.left) / s.width - 0.5, (e.clientY - s.top) / s.height - 0.5] as const;
        c.pan = [c.pan[0] + q[0] * (c.zoom - zoom), c.pan[1] + q[1] * (c.zoom - zoom)];
      }
      c.zoom = zoom;
      changed();
    };
    const listening = new AbortController();
    const { signal } = listening;
    grip.addEventListener('pointerdown', down, { signal });
    grip.addEventListener('pointermove', move, { signal });
    grip.addEventListener('pointerup', up, { signal });
    grip.addEventListener('pointercancel', up, { signal });
    grip.addEventListener('wheel', wheel, { passive: false, signal });
    grip.addEventListener('contextmenu', (e) => e.preventDefault(), { signal });
    return () => {
      listening.abort();
      stop();
      reset.current = () => {};
      update.current = () => {};
      delete grip.dataset.grabbing;
    };
  }, [grip, stage]);
  return {
    moved,
    reset: () => reset.current(),
    ...look,
    aim: (turn: number, tilt: number) => {
      camera.current.turn = turn;
      camera.current.tilt = tilt;
      update.current();
    },
    /** At her from a side, whatever camera the dance has. */
    look: (turn: number, tilt: number) => {
      camera.current = { ...camera.current, turn, tilt, pan: [0, 0], free: true };
      update.current();
    },
    spin: (dx: number, dy: number) => {
      spun(camera.current, dx, dy);
      update.current();
    },
  };
}
