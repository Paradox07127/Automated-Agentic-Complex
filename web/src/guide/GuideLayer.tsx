import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getBridge } from '../bridge';
import { GUIDE_DEMO } from '../shell/demo';
import { overlayOpen } from '../ui';
import { canOpen } from './engine';
import { GuideRun, type GuideEnd } from './GuideRun';
import { pageTour, type GuideTour } from './tours';

/** Window event the top bar's 「?」 sends: the open page's tour again. */
export const REPLAY_GUIDE = 'endfield:guide-replay';

/** A page's tour waits this long after the page opens, so the page's entrance has played. */
const SETTLE_MS = 600;
/** How often a waiting tour looks again for its targets and for a closed dialog. */
const RETRY_MS = 500;

export interface GuideLayerProps {
  /** The open route's id. */
  page: string | undefined;
  /** `still=1`: a tour opens by itself only when `demo=guide` names it. */
  still: boolean;
  demo: string | null;
}

/** The main window's page tours: each opens by itself on its page's first visit after first-run setup, not over a dialog or drawer. */
export function GuideLayer({ page, still, demo }: GuideLayerProps) {
  const tour = pageTour(page);
  const [seen, setSeen] = useState<readonly string[] | null>(null);
  const [run, setRun] = useState<{ tour: GuideTour; saved: Readonly<Record<string, unknown>> } | null>(null);
  // The tour that ended on this visit of the page: a `demo=guide` still opens it once.
  const [endedHere, setEndedHere] = useState<string | null>(null);
  const current = useRef(page);
  current.current = page;
  const starting = useRef(false);
  const bridge = getBridge();
  const roster = useQuery({ queryKey: ['character', 'list'], queryFn: () => getBridge().character.list(), enabled: bridge.capabilities.avatar && run != null });
  const me = roster.data?.find((c) => c.active);

  // Read on every page change: 重新运行首次设置 empties the list while this window stays open.
  useEffect(() => {
    let live = true;
    setEndedHere(null);
    void getBridge().guide.state().then(
      (s) => live && setSeen(s.seen),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [page]);

  const start = useCallback((t: GuideTour) => {
    if (starting.current) return;
    starting.current = true;
    const open = (saved: Readonly<Record<string, unknown>>) => {
      starting.current = false;
      if (current.current === t.page && canOpen(t)) setRun({ tour: t, saved });
    };
    void getBridge().settings.read().then(
      (r) => open(r.saved),
      () => open({}),
    );
  }, []);

  const end = (how: GuideEnd) => {
    if (!run) return;
    const id = run.tour.id;
    setRun(null);
    setEndedHere(id);
    if (how === 'missing') return;
    setSeen((s) => [...(s ?? []), id]);
    void getBridge().guide.mark(id).catch(() => {});
  };

  // Leaving the page ends its tour as a skip.
  useEffect(() => {
    if (run && run.tour.page !== page) end('skip');
  }, [page]);

  const wanted = tour != null && run == null && endedHere !== tour.id && (still ? demo === GUIDE_DEMO : seen != null && !seen.includes(tour.id));
  useEffect(() => {
    if (!wanted || !tour) return;
    const check = () => {
      if (!overlayOpen() && canOpen(tour)) start(tour);
    };
    let poll = 0;
    const first = window.setTimeout(() => {
      check();
      poll = window.setInterval(check, RETRY_MS);
    }, SETTLE_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(poll);
    };
  }, [wanted, tour, start]);

  useEffect(() => {
    const onReplay = () => {
      if (tour && !run) start(tour);
    };
    window.addEventListener(REPLAY_GUIDE, onReplay);
    return () => window.removeEventListener(REPLAY_GUIDE, onReplay);
  }, [tour, run, start]);

  if (!run || run.tour.page !== page) return null;
  return <GuideRun key={run.tour.id} tour={run.tour} saved={run.saved} her={{ name: me?.name ?? '', head: me?.head }} onEnd={end} />;
}
