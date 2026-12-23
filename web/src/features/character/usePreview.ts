// The shell draws the live preview into the page's preview layer, under the page's UI and over the room; without a layer, over
// the stage on top of everything, so anything the page draws over the stage has to make it hide.
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { getBridge, type PreviewPlacement } from '../../bridge';
import { bridgeFailure, failureLine, type Failure } from '../../domain/errorText';
import { MODAL_ROOT_ID } from '../../ui';

export const PREVIEW_LAYER = '[data-preview-layer]';

let lookRevision = 0;
const lookListeners = new Set<() => void>();
/** The stage whose show the shell's one preview answers now: a stage that leaves after another showed hides nothing. */
let owner: object | null = null;

export function previewLookChanged(): void {
  lookRevision += 1;
  for (const listener of lookListeners) listener();
}

export const CHAR_SETTINGS_KEY = ['character', 'settings'];
const renderSettings = (data: unknown) => {
  const saved = (data as { saved?: Record<string, unknown> } | undefined)?.saved ?? {};
  return JSON.stringify(Object.keys(saved).filter((k) => k.startsWith('rnd.') || k === 'beh.physics' || k === 'beh.importedPhysics' || k === 'beh.clothLightness').sort().map((k) => [k, saved[k]]));
};

const overlaps = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

function previewCovered(stage: Element): boolean {
  if (document.querySelector(PREVIEW_LAYER)) return false;
  if ((document.getElementById(MODAL_ROOT_ID)?.childElementCount ?? 0) > 0) return true;
  if (document.querySelector('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')) return true;
  const r = stage.getBoundingClientRect();
  return Array.from(document.querySelectorAll('[role="menu"], [role="listbox"][data-overlay], [data-stub="Toast"]')).some((el) => overlaps(r, el.getBoundingClientRect()));
}

function usePreviewOverlay(stage: HTMLElement | null): boolean {
  const [covered, setCovered] = useState(false);
  useEffect(() => {
    if (!stage) return;
    let frame = 0;
    const check = () => {
      frame = 0;
      setCovered(previewCovered(stage));
    };
    check();
    const observer = new MutationObserver(() => {
      if (!frame) frame = requestAnimationFrame(check);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [stage]);
  return covered;
}

function clipped(el: Element, r: DOMRect): boolean {
  // innerWidth and innerHeight are whole CSS px; at a fractional scale (175 %) the viewport they stand for is up to 1 px wider or narrower.
  if (r.left < -1 || r.top < -1 || r.right > window.innerWidth + 1 || r.bottom > window.innerHeight + 1) return true;
  for (let p = el.parentElement; p; p = p.parentElement) {
    const s = getComputedStyle(p);
    // A display: contents box has no rect of its own (0×0) and clips nothing, whatever its overflow says.
    if (s.display === 'contents' || (s.overflowX === 'visible' && s.overflowY === 'visible')) continue;
    const c = p.getBoundingClientRect();
    if (r.left < c.left - 0.5 || r.top < c.top - 0.5 || r.right > c.right + 0.5 || r.bottom > c.bottom + 0.5) return true;
  }
  return false;
}

interface LivePreviewWant {
  character: string;
  action: string | undefined;
  appearance?: string | undefined;
  request?: number | undefined;
  loop?: boolean | undefined;
  stage?: boolean | undefined;
  blocked: boolean;
}

type PreviewPhase = { phase: 'idle' | 'loading' | 'live' } | { phase: 'failed'; message: string; failure: Failure };

export function useLivePreview(stage: HTMLElement | null, want: LivePreviewWant): PreviewPhase & { progress: number | null; retry: () => void } {
  const covered = usePreviewOverlay(stage);
  const loop = !!want.loop && !!want.action;
  const asStage = !!want.stage && !!want.action;
  const [status, setStatus] = useState<PreviewPhase>({ phase: 'idle' });
  const [report, setReport] = useState<{ fraction: number | null; seen: boolean }>({ fraction: null, seen: false });
  const [drawn, setDrawn] = useState(false);
  const off = covered || want.blocked;
  const next = { ...want, loop, stage: asStage, off };
  const latest = useRef(next);
  latest.current = next;
  const schedule = useRef<() => void>(() => {});
  const retry = useRef<() => void>(() => {});
  const qc = useQueryClient();
  const render = useRef('');

  useEffect(() => {
    const read = () => renderSettings(qc.getQueryData(CHAR_SETTINGS_KEY));
    render.current = read();
    return qc.getQueryCache().subscribe((e) => {
      if (e.type !== 'updated' || e.query.queryHash !== JSON.stringify(CHAR_SETTINGS_KEY)) return;
      const next = read();
      if (next === render.current) return;
      render.current = next;
      schedule.current();
    });
  }, [qc]);

  useEffect(() => {
    const bridge = getBridge();
    if (!stage || !window.agenticComplex || bridge.surface !== 'main' || !bridge.capabilities.avatar) return;
    const preview = bridge.avatar.preview;
    const unsubscribe = preview.onProgress((p) => setReport((r) => ({ fraction: p?.fraction ?? null, seen: r.seen || p !== null })));
    let frame = 0;
    let sent = '';
    let failed = '';
    let active = '';
    let seq = 0;
    const self = {};
    const hide = (failure?: Failure) => {
      seq++;
      active = '';
      setStatus(failure ? { phase: 'failed', message: failureLine(failure, 'preview'), failure } : { phase: 'idle' });
      if (!sent) return;
      sent = '';
      if (owner !== self) return;
      owner = null;
      void preview.hide();
    };
    const report = () => {
      frame = 0;
      const { character, action, appearance, request, loop, stage: asStage, off } = latest.current;
      const what = `${character}|${action ?? ''}|${loop ? 'loop' : ''}|${asStage ? 'stage' : ''}|${appearance ?? ''}|${request ?? ''}`;
      const s = stage.getBoundingClientRect();
      const layer = document.querySelector(PREVIEW_LAYER) ?? stage;
      const r = layer === stage ? s : layer.getBoundingClientRect();
      // A failed show is tried again once her look or a render setting changes.
      const drawing = `${what}|${lookRevision}|${render.current}`;
      if (failed === drawing) return;
      if (off || document.hidden || s.width <= 0 || s.height <= 0 || r.width <= 0 || r.height <= 0 || clipped(layer, r)) {
        if (sent) hide();
        return;
      }
      const at: PreviewPlacement = {
        x: Math.round(r.left),
        y: Math.round(r.top),
        w: Math.round(r.width),
        h: Math.round(r.height),
        ...(action && { action }),
        ...(loop && { loop }),
        ...(request != null && { request }),
        ...(asStage && { stage: true }),
      };
      const key = `${drawing}|${at.x},${at.y},${at.w},${at.h}`;
      if (key === sent) return;
      sent = key;
      if (active !== what) {
        active = what;
        failed = '';
        setStatus({ phase: 'loading' });
        setReport((r) => ({ ...r, seen: false }));
      }
      const n = ++seq;
      owner = self;
      const reject = (e?: unknown) => {
        if (n !== seq) return;
        failed = drawing;
        const { code, detail } = bridgeFailure(e);
        hide({ code: code ?? '', detail: detail || undefined });
      };
      preview.show(at).then(
        (on) => {
          if (n !== seq) return;
          if (!on) return reject();
          setStatus({ phase: 'live' });
          setDrawn(true);
        },
        reject,
      );
    };
    schedule.current = () => {
      if (!frame) frame = requestAnimationFrame(report);
    };
    retry.current = () => {
      failed = '';
      schedule.current();
    };
    const later = () => schedule.current();
    // A hidden document runs no animation frame, so the scheduled report would only hide once it is visible again.
    const visibility = () => {
      if (!document.hidden) later();
      else if (sent) hide();
    };
    const listening = new AbortController();
    const { signal } = listening;
    lookListeners.add(later);
    report();
    const ro = new ResizeObserver(later);
    ro.observe(stage);
    const layer = document.querySelector(PREVIEW_LAYER);
    if (layer) ro.observe(layer);
    window.addEventListener('resize', later, { signal });
    document.addEventListener('scroll', later, { capture: true, signal });
    document.addEventListener('transitionend', later, { capture: true, signal });
    document.addEventListener('animationend', later, { capture: true, signal });
    document.addEventListener('visibilitychange', visibility, { signal });
    return () => {
      schedule.current = () => {};
      retry.current = () => {};
      lookListeners.delete(later);
      cancelAnimationFrame(frame);
      ro.disconnect();
      listening.abort();
      unsubscribe();
      hide();
    };
  }, [stage]);

  useEffect(() => schedule.current(), [off, want.character, want.action, loop, asStage, want.appearance, want.request]);
  const placed = status.phase === 'loading' || status.phase === 'live';
  // A service that reports no progress: the first show on this stage counts 0 until her first frame.
  const progress = !placed ? null : (report.fraction ?? (status.phase === 'loading' && !drawn && !report.seen ? 0 : null));
  return { ...status, progress, retry: () => retry.current() };
}
