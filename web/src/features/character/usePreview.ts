// The shell draws the live preview into the page's preview layer, under the page's UI and over the room.
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { PREVIEW_LAYER } from '../../../../protocol/ui-bridge/shell.mts';
import { getBridge, type PreviewPlacement, type SettingsSnapshot } from '../../bridge';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { SAVED_QUERY } from '../../data/settings';
import { bridgeFailure, failureLine, type Failure } from '../../domain/errorText';

let lookRevision = 0;
const lookListeners = new Set<() => void>();
/** The stage whose show the shell's one preview answers now: a stage that leaves after another showed hides nothing. */
let owner: object | null = null;
export const previewPlaced = () => owner !== null;
/** The characters shown so far: the shell keeps their motion libraries and shows them again without agentd. */
const known = new Set<string>();
/** The states of agentd's process in which the shell answers `offline` at once; in the others it waits for agentd. */
const AGENTD_DOWN: ReadonlySet<string> = new Set(['backoff', 'port_in_use', 'failed']);

export function previewLookChanged(): void {
  lookRevision += 1;
  for (const listener of lookListeners) listener();
}

const PREVIEW_ROWS: ReadonlySet<string> = new Set(['beh.physics', 'beh.wind', 'beh.importedPhysics', 'beh.clothLightness', 'beh.mmdSwing', 'beh.faceLife']);
const renderSettings = (saved: Record<string, unknown> = {}) =>
  JSON.stringify(Object.keys(saved).filter((k) => k.startsWith('rnd.') || PREVIEW_ROWS.has(k)).sort().map((k) => [k, saved[k]]));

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
  /** Another one each time the page moves the stage element elsewhere. */
  place?: number | undefined;
  blocked: boolean;
}

type PreviewPhase = { phase: 'idle' | 'loading' } | { phase: 'live'; what: string } | { phase: 'failed'; what: string; message: string; failure: Failure };

/** What a show puts on the stage, but for its place and the render settings. */
const whatOf = ({ character, action, loop, stage, appearance, request }: LivePreviewWant) =>
  `${character}|${action ?? ''}|${loop ? 'loop' : ''}|${stage ? 'stage' : ''}|${appearance ?? ''}|${request ?? ''}`;

export function useLivePreview(stage: HTMLElement | null, want: LivePreviewWant): PreviewPhase & { progress: number | null; retry: () => void } {
  const loop = !!want.loop && !!want.action;
  const [status, setStatus] = useState<PreviewPhase>({ phase: 'idle' });
  const [report, setReport] = useState<{ fraction: number | null; seen: boolean }>({ fraction: null, seen: false });
  const [drawn, setDrawn] = useState(false);
  const runtime = useRuntimeSnapshot();
  const linked = runtime?.agentd_connection === 'connected';
  const next = { ...want, loop, linked, agentdDown: runtime !== null && AGENTD_DOWN.has(runtime.processes.agentd.state) };
  const latest = useRef(next);
  latest.current = next;
  const schedule = useRef<() => void>(() => {});
  const retry = useRef<() => void>(() => {});
  const qc = useQueryClient();
  const render = useRef('');

  useEffect(() => {
    const read = () => renderSettings(qc.getQueryData<SettingsSnapshot>(SAVED_QUERY.queryKey)?.saved);
    render.current = read();
    return qc.getQueryCache().subscribe((e) => {
      if (e.type !== 'updated' || e.query.queryHash !== JSON.stringify(SAVED_QUERY.queryKey)) return;
      const next = read();
      if (next === render.current) return;
      render.current = next;
      schedule.current();
    });
  }, [qc]);

  useEffect(() => {
    const bridge = getBridge();
    if (!stage || !window.agenticComplex || bridge.surface !== 'main') return;
    const preview = bridge.avatar.preview;
    const unsubscribe = preview.onProgress((p) => setReport((r) => ({ fraction: p?.fraction ?? null, seen: r.seen || p !== null })));
    let frame = 0;
    let sent = '';
    let failed = '';
    let pressed = false;
    let active = '';
    let seq = 0;
    const self = {};
    const hide = (fault?: { what: string; failure: Failure }) => {
      seq++;
      active = '';
      setStatus(fault ? { phase: 'failed', message: failureLine(fault.failure, 'preview'), ...fault } : { phase: 'idle' });
      if (!sent) return;
      sent = '';
      if (owner !== self) return;
      owner = null;
      void preview.hide();
    };
    const report = () => {
      frame = 0;
      const { character, action, request, loop, stage: asStage, blocked, linked, agentdDown } = latest.current;
      const what = whatOf(latest.current);
      const s = stage.getBoundingClientRect();
      const layer = document.querySelector(PREVIEW_LAYER);
      const r = layer?.getBoundingClientRect();
      // A failed show is tried again once her look or a render setting changes.
      const drawing = `${what}|${lookRevision}|${render.current}`;
      if (failed === drawing) return;
      if (blocked || document.hidden || s.width <= 0 || s.height <= 0 || !layer || !r || r.width < 0.5 || r.height < 0.5 || clipped(layer, r)) {
        if (sent) hide();
        return;
      }
      // Her stance is the page's own ask, an action one the user picked.
      if (agentdDown && !sent && !action && !pressed && !known.has(character)) {
        failed = drawing;
        hide({ what, failure: { code: 'offline' } });
        return;
      }
      pressed = false;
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
      const key = `${drawing}|${at.x},${at.y},${at.w},${at.h}@${window.devicePixelRatio}`;
      if (key === sent) return;
      sent = key;
      if (active !== what) {
        active = what;
        failed = '';
        setStatus({ phase: 'loading' });
        setReport({ fraction: null, seen: false });
      }
      const n = ++seq;
      owner = self;
      const reject = (e?: unknown) => {
        if (n !== seq) return;
        failed = drawing;
        const { code, detail } = bridgeFailure(e);
        hide({ what, failure: { code: code ?? '', detail: detail || undefined } });
        // agentd came back while the answer was on its way.
        if (code === 'offline' && !linked && latest.current.linked) retry.current();
      };
      preview.show(at).then(
        (on) => {
          if (n !== seq) return;
          if (!on) return reject();
          known.add(character);
          setStatus({ phase: 'live', what });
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
      pressed = true;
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

  useEffect(() => schedule.current(), [want.blocked, want.character, want.action, loop, want.stage, want.appearance, want.request, want.place]);
  // A show agentd was away for is asked again once it is back.
  useEffect(() => {
    if (linked && status.phase === 'failed' && status.failure.code === 'offline') retry.current();
  }, [linked]);
  const placed = status.phase === 'loading' || status.phase === 'live';
  // A service that reports no progress: the first show on this stage counts 0 until her first frame.
  const progress = !placed ? null : (report.fraction ?? (status.phase === 'loading' && !drawn && !report.seen ? 0 : null));
  // The page has asked for another since: that one is loading, or waits while the stage is blocked.
  const shown: PreviewPhase = (status.phase === 'live' || status.phase === 'failed') && status.what !== whatOf(next)
    ? { phase: status.phase === 'failed' && want.blocked ? 'idle' : 'loading' } : status;
  return { ...shown, progress, retry: () => retry.current() };
}
