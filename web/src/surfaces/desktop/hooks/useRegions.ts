import { useEffect, type RefObject } from 'react';
import { fxCalm } from '../../../ui/fx/motion';
import { getBridge, type Blur, type GlassRect, type Region } from '../../../bridge';

const SELECTOR = '[data-region], [data-drag]';
const GLASS = '[data-glass]';
const BLUR = '[data-blur]';
const WATCHED = `${SELECTOR}, ${GLASS}, ${BLUR}`;
const MARKS = ['data-region', 'data-drag', 'data-glass', 'data-blur'];

/** A region or glass card came, went, or was marked or unmarked: the ResizeObserver watches the new set. */
function regionsChanged(r: MutationRecord): boolean {
  if (r.type === 'attributes') return MARKS.includes(r.attributeName ?? '');
  return [...r.addedNodes, ...r.removedNodes].some((n) => n instanceof Element && (n.matches(WATCHED) || n.querySelector(WATCHED) != null));
}

/** An attribute of a shape inside an SVG (a stroke drawn frame by frame): it moves no box. */
const inSvg = (r: MutationRecord) => r.type === 'attributes' && r.target instanceof SVGElement && !(r.target instanceof SVGSVGElement);
/** A transform moves a card without a resize or a mutation: report again once it settles. */
const SETTLED = ['animationend', 'animationcancel', 'transitionend', 'transitioncancel'];
/** What a hover or a focus shows comes at once under reduced motion, with none of the events above. */
const POINTED = ['pointerover', 'pointerout', 'focusin', 'focusout'];

function collect(root: HTMLElement): Region[] {
  // What is not visible, or on its way out (inert, and hidden from assistive tech too), takes no click: it is no region.
  return [...root.querySelectorAll<HTMLElement>(SELECTOR)].filter((el) => !el.closest('[inert][aria-hidden]') && getComputedStyle(el).visibility !== 'hidden').map((el) => {
    const r = el.getBoundingClientRect();
    const region: Region = { x: r.left, y: r.top, width: r.width, height: r.height };
    if (el.hasAttribute('data-drag')) region.drag = true;
    return region;
  });
}

function glassRects(root: HTMLElement): GlassRect[] {
  return [...root.querySelectorAll<HTMLElement>(GLASS)].flatMap((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? [{ x: r.left, y: r.top, w: r.width, h: r.height, ...(el.dataset.glass && { id: el.dataset.glass }) }] : [];
  });
}

/** The box of `el` as it shows now, by the opacity and the `clip-path: inset()` (Talk's growth) of what it is in under `root`. */
function blurOf(el: HTMLElement, root: HTMLElement): Blur {
  const box = (e: Element) => {
    const r = e.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  };
  const blur: Blur = { ...box(el), alpha: 1, clip: { ...box(el), radius: 0 } };
  for (let e: HTMLElement | null = el; e && e !== root; e = e.parentElement) {
    const { opacity, clipPath } = getComputedStyle(e);
    blur.alpha *= Number(opacity || 1);
    const [insets, round] = (/^inset\((.*)\)$/.exec(clipPath)?.[1] ?? '').split(' round ').map((s) => s.split(' ').map(parseFloat));
    if (!round) continue;
    const [top = 0, right = top, bottom = top, left = right] = insets!, r = box(e);
    blur.clip = { x: r.x + left, y: r.y + top, width: Math.max(0, r.width - left - right), height: Math.max(0, r.height - top - bottom), radius: round[0]! };
  }
  return blur;
}

/**
 * Reports the `[data-region]` (clickable) and `[data-drag]` (moves the panel) rects under `ref` as the panel's interactive
 * regions, coalesced per task (not per animation frame: a hidden panel gets none, and it stays hidden until it reports a
 * region) and only when they changed. Clicks outside them pass through to the desktop. The `[data-glass]` cards go with
 * them as `glass` rects, which native backs with glass. Under the `[data-blur]` glass native blurs the desktop
 * (`window.setBlur`), told at each frame while an animation moves or fades it.
 */
export function useRegions(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const bridge = getBridge();
    let sent = '';
    let blurred = 'null';
    let queued = false;
    let live = true;
    const report = () => {
      queued = false;
      if (!live) return;
      const running = whenAnimated();
      const el = root.querySelector<HTMLElement>(BLUR), blur = el && blurOf(el, root), blurKey = JSON.stringify(blur);
      if (blurKey !== blurred) {
        blurred = blurKey;
        bridge.window.setBlur(blur);
      }
      // A card on its way out starts its clip by a timer, which nothing here hears: it is followed until it is gone.
      if (el && (el.closest('[inert][aria-hidden]') || running.some((a) => (a.effect as KeyframeEffect).target?.contains(el)))) nextFrame();
      const regions = collect(root);
      const glass = glassRects(root);
      const key = JSON.stringify([regions, glass]);
      if (key === sent) return;
      sent = key;
      bridge.window.setInteractiveRegions(regions, glass);
    };
    // A game clip (Web Animations) fires no animationend: what it moves is reported again once it ends.
    const awaited = new WeakSet<Animation>();
    const whenAnimated = () => {
      const running = (root.getAnimations?.({ subtree: true }) ?? []).filter((a) => a.playState === 'running');
      for (const a of running) {
        if (awaited.has(a)) continue;
        awaited.add(a);
        a.finished.then(later, later);
      }
      return running;
    };
    const later = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(report);
    };
    let framed = false;
    const nextFrame = () => {
      if (framed) return;
      framed = true;
      requestAnimationFrame(() => {
        framed = false;
        later();
      });
    };
    // A row of buttons ends a dozen animations in a frame: their ends are read once, at the next one.
    const settled = (e: Event) => {
      const t = e.target;
      // An animation around a region moves it as well as one inside it.
      if (t instanceof Element && (t.closest(WATCHED) != null || t.querySelector(WATCHED) != null)) nextFrame();
    };
    const pointed = (e: Event) => fxCalm() && settled(e);
    const ro = new ResizeObserver(later);
    const watch = () => {
      ro.disconnect();
      ro.observe(root);
      root.querySelectorAll(WATCHED).forEach((el) => ro.observe(el));
    };
    const mo = new MutationObserver((records) => {
      const moves = records.filter((r) => !inSvg(r));
      if (moves.some(regionsChanged)) watch();
      if (moves.length > 0) later();
    });
    // The panels' CSS places a card, or shows the bubble's hover row, by these too, without a resize.
    const moves = ['data-side', 'data-tip', 'data-mirror', 'data-tail', 'data-mode', 'data-open'];
    mo.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: [...MARKS, 'class', 'style', ...moves] });
    window.addEventListener('resize', later);
    SETTLED.forEach((type) => root.addEventListener(type, settled));
    POINTED.forEach((type) => root.addEventListener(type, pointed));
    watch();
    report();
    return () => {
      live = false;
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener('resize', later);
      SETTLED.forEach((type) => root.removeEventListener(type, settled));
      POINTED.forEach((type) => root.removeEventListener(type, pointed));
    };
  }, [ref]);
}
