import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { getBridge } from '../bridge';
import { useRoster } from '../data/roster';
import i18next from '../i18n';
import { GUIDE_DEMO } from '../shell/demo';
import { useSavedSettingsRead } from '../shell/hotkeys';
import { toast } from '../shell/toast';
import { overlayOpen } from '../ui';
import { canOpen } from './engine';
import type { GuideEnd } from './GuideRun';
import { narrator, type Narrator } from './narrate';
import { navigate } from '../shell/nav';
import { pageTour, TOURS, type GuideTour } from './tours';

/** The tour's card and frame, whose code loads when a tour first opens. */
export const loadGuideRun = () => import('./GuideRun');
const GuideRun = lazy(() => loadGuideRun().then((m) => ({ default: m.GuideRun })));

/** Window event 重看本页导览 in the 公告 window sends: the open page's tour again. */
export const REPLAY_GUIDE = 'guide:replay';

/** Window event a manual entry's 带我用 sends; its detail is a strong tour's id. */
const START_GUIDE = 'guide:start';

/** Goes to the strong tour's `start` and runs it there once its first target is on screen. */
export const startTour = (id: string): void => void window.dispatchEvent(new CustomEvent(START_GUIDE, { detail: id }));

/** A page's tour waits this long after the page opens, so the page's entrance has played. */
const SETTLE_MS = 600;
/** How often a waiting tour looks again for its targets and for a closed dialog. */
const RETRY_MS = 500;
/** How long a user-requested strong tour waits for its first anchor before reporting it unavailable. */
const START_TIMEOUT_MS = 5000;

const unavailable = () => toast(i18next.t('guide:run.unavailable'), { severity: 'warning' });

/** Runs `check` SETTLE_MS from now and every RETRY_MS after; returns what stops it. */
function afterSettle(check: () => void): () => void {
  let poll = 0;
  const first = window.setTimeout(() => {
    poll = window.setInterval(check, RETRY_MS);
    check();
  }, SETTLE_MS);
  return () => {
    window.clearTimeout(first);
    window.clearInterval(poll);
  };
}

/** The tour's page, or one a step's `at` goes to. */
const onTourPage = (t: GuideTour, page: string | undefined): boolean => t.page === page || t.steps.some((s) => s.at?.page === page);

interface GuideLayerProps {
  /** The open route's id. */
  page: string | undefined;
  /** `still=1`: a tour opens by itself only when `demo=guide` names it. */
  still: boolean;
  demo: string | null;
}

/**
 * The main window's page tours: each opens by itself on its page's first visit after first-run setup, not over a dialog or drawer.
 * A strong tour opens only on START_GUIDE.
 */
export function GuideLayer({ page, still, demo }: GuideLayerProps) {
  const tour = pageTour(page);
  const [seen, setSeen] = useState<readonly string[] | null>(null);
  const [run, setRun] = useState<GuideTour | null>(null);
  // The tour that ended on this visit of the page: a `demo=guide` still opens it once.
  const [endedHere, setEndedHere] = useState<string | null>(null);
  // The strong tour 带我用 asked for, until it opens or the user goes to another page.
  const [asked, setAsked] = useState<GuideTour | null>(null);
  const current = useRef(page);
  current.current = page;
  const { data: saved = {}, isPending: unread } = useSavedSettingsRead();
  const roster = useRoster(getBridge().capabilities.avatar && run != null);
  const me = roster.data?.find((c) => c.active);
  const [voice, setVoice] = useState<Narrator | null>(null);

  // Her voice for this tour, asked once as it opens.
  useEffect(() => {
    if (!run || !me || unread) return;
    let live = true;
    let mine: Narrator | null = null;
    void narrator(me.id, (saved.voice_volume as number | undefined) ?? 1).then(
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

  const end = (how: GuideEnd) => {
    if (!run) return;
    const { id } = run;
    setRun(null);
    // A strong tour is never marked seen, and the page's own tour does not open right after it.
    if (run.kind === 'strong') {
      if (how === 'missing') toast(i18next.t('guide:run.targetMissing'), { severity: 'warning' });
      return setEndedHere(tour?.id ?? id);
    }
    setEndedHere(id);
    setSeen((s) => [...(s ?? []), id]);
    void getBridge().guide.mark(id).catch((e) => {
      console.error('guide mark failed', e);
      toast(i18next.t('guide:run.markFailed'), { severity: 'warning' });
    });
  };

  // Leaving the page ends its tour as a skip, and drops a strong tour that has not opened yet.
  useEffect(() => {
    if (run && !onTourPage(run, page)) end('skip');
    if (asked && asked.page !== page) setAsked(null);
  }, [page]);

  useEffect(() => {
    const onStart = (e: Event) => {
      const t = TOURS.find((x) => x.kind === 'strong' && x.id === (e as CustomEvent<unknown>).detail);
      if (!t) return unavailable();
      if (run) end('skip');
      setAsked(t);
      if (t.start) navigate(t.start);
    };
    window.addEventListener(START_GUIDE, onStart);
    return () => window.removeEventListener(START_GUIDE, onStart);
  }, [run]);

  useEffect(() => {
    if (!asked || run) return;
    const began = Date.now();
    return afterSettle(() => {
      if (current.current === asked.page && !overlayOpen() && canOpen(asked)) setRun(asked);
      else if (Date.now() - began >= START_TIMEOUT_MS) unavailable();
      else return;
      setAsked(null);
    });
  }, [asked, run]);

  const wanted = tour != null && run == null && asked == null && endedHere !== tour.id && (still ? demo === GUIDE_DEMO : seen != null && !seen.includes(tour.id));
  useEffect(() => {
    if (!wanted || !tour) return;
    // Looked for again only after the page changed: a target that never shows, or a dialog left open, costs nothing meanwhile.
    let changed = true;
    const changes = new MutationObserver(() => (changed = true));
    changes.observe(document.body, { subtree: true, childList: true, attributes: true });
    const stop = afterSettle(() => {
      if (!changed) return;
      changed = false;
      if (!overlayOpen() && canOpen(tour)) setRun(tour);
    });
    return () => {
      stop();
      changes.disconnect();
    };
  }, [wanted, tour]);

  useEffect(() => {
    const onReplay = () => {
      if (run) return;
      if (tour && canOpen(tour)) setRun(tour);
      else unavailable();
    };
    window.addEventListener(REPLAY_GUIDE, onReplay);
    return () => window.removeEventListener(REPLAY_GUIDE, onReplay);
  }, [tour, run]);

  if (!run || unread || !onTourPage(run, page)) return null;
  return (
    <Suspense fallback={null}>
      <GuideRun key={run.id} tour={run} saved={saved} her={{ name: me?.name ?? '', head: me?.head }} voice={voice} onEnd={end} />
    </Suspense>
  );
}
