import { useQueryClient } from '@tanstack/react-query';
import { lazy, startTransition, useEffect, useRef, useState } from 'react';
import { getBridge } from '../bridge';
import { markTour } from '../data/guide';
import { useRoster } from '../data/roster';
import i18next from '../i18n';
import { useSavedSettings } from '../data/settings';
import { toast } from '../shell/toast';
import { overlayOpen } from '../ui';
import { whileShown } from '../ui/whileShown';
import { canOpen } from './engine';
import { narrator, type Narrator } from './narrate';
import { navigate } from '../shell/nav';
import { pageTour, TOURS, type GuideTour } from './tours';

/** The tour's card and frame, whose code loads when a tour first opens. */
export const loadGuideRun = () => import('./GuideRun');
const GuideRun = lazy(() => loadGuideRun().then((m) => ({ default: m.GuideRun })));

/** Window event 重看本页导览 in the 公告 window sends: the open page's tour again. */
export const REPLAY_GUIDE = 'guide:replay';

/** Window event a manual entry's 带我用 sends; its detail is the tour's id. */
const START_GUIDE = 'guide:start';

/** Goes to the tour's `start` and runs it there once its first target is on screen. */
export const startTour = (id: string): void => void window.dispatchEvent(new CustomEvent(START_GUIDE, { detail: id }));

/** A page's tour waits this long after the page opens, so the page's entrance has played. */
const SETTLE_MS = 600;
/** How often a waiting tour looks again for its targets and for a closed dialog. */
const RETRY_MS = 500;
/** How long a tour asked for waits for its first anchor before reporting it unavailable. */
const START_TIMEOUT_MS = 5000;

const unavailable = () => toast(i18next.t('guide:run.unavailable'), { severity: 'warning' });

/** Runs `check` SETTLE_MS from now and, while the page shows, every RETRY_MS after; returns what stops it. */
function afterSettle(check: () => void): () => void {
  let stop: (() => void) | undefined;
  const first = window.setTimeout(() => {
    stop = whileShown(check, RETRY_MS);
    check();
  }, SETTLE_MS);
  return () => {
    window.clearTimeout(first);
    stop?.();
  };
}

/** The tour's page, or one a step's `at` goes to. */
const onTourPage = (t: GuideTour, page: string | undefined): boolean => t.page === page || t.steps.some((s) => s.at?.page === page);

interface GuideLayerProps {
  /** The open route's id. */
  page: string | undefined;
  /** `still=1`: no tour opens by itself. */
  still: boolean;
}

/**
 * The main window's page tours: each opens by itself on its page's first visit after first-run setup, not over a dialog or drawer.
 * One with a `start` opens only on START_GUIDE.
 */
export function GuideLayer({ page, still }: GuideLayerProps) {
  const tour = pageTour(page);
  const [seen, setSeen] = useState<readonly string[] | null>(null);
  const [run, setRun] = useState<GuideTour | null>(null);
  // The tour that ended on this visit of the page: a `demo=guide` still opens it once.
  const [endedHere, setEndedHere] = useState<string | null>(null);
  // The tour 带我用 asked for, until it opens or the user goes to another page.
  const [asked, setAsked] = useState<GuideTour | null>(null);
  const current = useRef(page);
  current.current = page;
  const { data: saved = {}, isPending: unread } = useSavedSettings();
  const roster = useRoster(getBridge().capabilities.avatar && run != null);
  const me = roster.data?.find((c) => c.active);
  const [voice, setVoice] = useState<Narrator | null>(null);
  const client = useQueryClient();

  // Her voice for this tour, asked once as it opens.
  useEffect(() => {
    if (!run || !me || unread) return;
    let live = true;
    let mine: Narrator | null = null;
    void narrator(client, me.id, (saved.voice_volume as number | undefined) ?? 1).then(
      (n) => {
        if (live) setVoice((mine = n));
        else n?.close();
      },
      (e) => console.warn('guide narrator failed', e),
    );
    return () => {
      live = false;
      mine?.close();
      setVoice(null);
    };
  }, [run, me?.id, unread]);

  // Read on every page change: 重新运行首次设置 empties the list while this window stays open.
  useEffect(() => {
    let live = true;
    setEndedHere(null);
    void getBridge().guide.state().then(
      (s) => live && setSeen(s.seen),
      (e) => console.error('guide state read failed', e),
    );
    return () => {
      live = false;
    };
  }, [page]);

  const end = () => {
    if (!run) return;
    const { id } = run;
    setRun(null);
    // The page's own tour does not open right after one asked for.
    if (run.start) return setEndedHere(tour?.id ?? id);
    setEndedHere(id);
    setSeen((s) => [...(s ?? []), id]);
    void markTour(client, id).catch((e) => {
      console.error('guide mark failed', e);
      toast(i18next.t('guide:run.markFailed'), { severity: 'warning' });
    });
  };

  // Leaving the page ends its tour, and drops one asked for that has not opened yet.
  useEffect(() => {
    if (run && !onTourPage(run, page)) end();
    if (asked && asked.page !== page) setAsked(null);
  }, [page]);

  useEffect(() => {
    const onStart = (e: Event) => {
      const t = TOURS.find((x) => x.start && x.id === (e as CustomEvent<unknown>).detail);
      if (!t) return unavailable();
      if (run) end();
      setAsked(t);
      navigate(t.start!);
    };
    window.addEventListener(START_GUIDE, onStart);
    return () => window.removeEventListener(START_GUIDE, onStart);
  }, [run]);

  useEffect(() => {
    if (!asked || run) return;
    const began = Date.now();
    return afterSettle(() => {
      if (current.current === asked.page && !overlayOpen() && canOpen(asked))
        startTransition(() => {
          setRun(asked);
          setAsked(null);
        });
      else if (Date.now() - began >= START_TIMEOUT_MS) {
        unavailable();
        setAsked(null);
      }
    });
  }, [asked, run]);

  const wanted = tour != null && run == null && asked == null && endedHere !== tour.id && !still && seen != null && !seen.includes(tour.id);
  useEffect(() => {
    if (!wanted || !tour) return;
    // Looked for again only after the page changed: a target that never shows, or a dialog left open, costs nothing meanwhile.
    let changed = true;
    const changes = new MutationObserver(() => (changed = true));
    changes.observe(document.body, { subtree: true, childList: true, attributes: true });
    const stop = afterSettle(() => {
      if (!changed) return;
      changed = false;
      if (!overlayOpen() && canOpen(tour)) startTransition(() => setRun(tour));
    });
    return () => {
      stop();
      changes.disconnect();
    };
  }, [wanted, tour]);

  useEffect(() => {
    const onReplay = () => {
      if (run) return;
      if (tour && canOpen(tour)) startTransition(() => setRun(tour));
      else unavailable();
    };
    window.addEventListener(REPLAY_GUIDE, onReplay);
    return () => window.removeEventListener(REPLAY_GUIDE, onReplay);
  }, [tour, run]);

  if (!run || unread || !onTourPage(run, page)) return null;
  return <GuideRun key={run.id} tour={run} saved={saved} her={{ name: me?.name ?? '', head: me?.head }} voice={voice} onEnd={end} />;
}
