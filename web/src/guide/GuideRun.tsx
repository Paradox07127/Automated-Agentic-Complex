import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, CharacterArt } from '../ui';
import { anchorOf, boxOf, fillKeys, nextStep, placeHer, placeTip, shownAfter, type Box, type Size } from './engine';
import type { Narrator } from './narrate';
import type { GuideTour } from './tours';
import { navigate } from '../shell/nav';
import { OVERLAY } from '../ui/overlay';
import { HudBrief } from '../ui/game';
import styles from './Guide.module.css';

/** The page a step's `at` opens has this long to draw the step's target; then the step is passed over. */
const WAIT_MS = 1500;

/** Room between a target and its frame. */
const PAD = 6;

/** Frames a targeted step goes on measuring after its target last moved. */
const QUIET_FRAMES = 10;

/** Document events that may move a target without a DOM change; MutationObserver, resize and ResizeObserver catch the rest. */
const WAKE_EVENTS = ['scroll', 'load', 'transitionrun', 'animationstart'] as const;

/** A finite animation or transition is playing (or in its delay): it may move the target with no event while it runs. */
const moving = () => document.getAnimations?.().some((a) => a.playState === 'running' && a.effect?.getComputedTiming().iterations !== Infinity) ?? false;

interface GuideRunProps {
  tour: GuideTour;
  /** settings.read's saved values, for `{key:…}` in the text. */
  saved: Readonly<Record<string, unknown>>;
  /** The current character, who speaks in her box. */
  her: { name: string; head?: string | undefined };
  /** Reads her lines aloud; null keeps her silent. */
  voice: Narrator | null;
  /** After the last step, on 跳过 and on Esc. */
  onEnd: () => void;
}

const sameSize = (a: Size, b: Size) => a.width === b.width && a.height === b.height;
const sameBox = (a: Box | null, b: Box) => a != null && a.left === b.left && a.top === b.top && sameSize(a, b);

/** The frame round a target: its box grown by PAD; a circle is as wide as the box's longer side. */
function frameOf(b: Box, circle: boolean): Box {
  if (!circle) return { left: b.left - PAD, top: b.top - PAD, width: b.width + PAD * 2, height: b.height + PAD * 2 };
  const d = Math.max(b.width, b.height) + PAD * 2;
  return { left: b.left + b.width / 2 - d / 2, top: b.top + b.height / 2 - d / 2, width: d, height: d };
}

const at = (b: Box): CSSProperties => ({ left: b.left, top: b.top, width: b.width, height: b.height });

/** One tour on screen: the frame over the step's target, the dimmed rest, and the step's card or her box. */
export function GuideRun({ tour, saved, her, voice, onEnd }: GuideRunProps) {
  const { t } = useTranslation(['guide', 'common']);
  const [index, setIndex] = useState(() => nextStep(tour, 0));
  // The steps already shown before this one: the count leaves out the steps passed over.
  const [passed, setPassed] = useState(0);
  const step = index >= 0 ? tour.steps[index] : undefined;
  const [box, setBox] = useState<Box | null>(null);
  /** The step's target is a switch that is off. */
  const [off, setOff] = useState(false);
  const [card, setCard] = useState<Size>({ width: 0, height: 0 });
  const [view, setView] = useState<Size>({ width: window.innerWidth, height: window.innerHeight });
  const cardRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const anchor = useRef<HTMLElement | null>(null);
  const leftStep = useRef(-1);
  // The card shows once its target's box is known: focus goes to it then.
  const shown = step != null && (step.target == null || box != null);

  const go = (from: number) => {
    if (leftStep.current === index) return;
    leftStep.current = index;
    const n = nextStep(tour, from);
    if (n < 0) return onEnd();
    setIndex(n);
    if (shown) setPassed((p) => p + 1);
  };
  const live = useRef({ go, end: onEnd });
  live.current = { go, end: onEnd };

  // Focus returns where it was when the tour ends.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    if (index < 0) live.current.end();
    return () => {
      if (before?.isConnected) before.focus();
    };
  }, []);

  // The frame and the card follow the target as the window resizes, the page scrolls or the target moves: measured on the
  // frames after such a change, until the target has stood still for QUIET_FRAMES.
  useLayoutEffect(() => {
    if (!step) return;
    anchor.current = null;
    setBox(null);
    setOff(false);
    const fitView = () => setView((p) => (sameSize(p, { width: window.innerWidth, height: window.innerHeight }) ? p : { width: window.innerWidth, height: window.innerHeight }));
    const { target } = step;
    if (!target) {
      fitView();
      window.addEventListener('resize', fitView);
      return () => window.removeEventListener('resize', fitView);
    }
    if (step.at && !anchorOf(target)) navigate(step.at);
    let frame = 0;
    let quiet = 0;
    let left = false;
    let last: Box | null = null;
    let lost: number | null = null;
    let on: string | undefined;
    const sized = new ResizeObserver(() => wake());
    // 'moved' keeps measuring on the next frame; 'left' when the step moved on or the tour ended.
    const measure = (): 'moved' | 'still' | 'left' => {
      if (!anchor.current?.isConnected || anchor.current.closest('[data-page-exit]')) {
        anchor.current = anchorOf(target);
        anchor.current?.scrollIntoView({ block: 'nearest' });
        if (anchor.current) sized.observe(anchor.current);
      }
      if (!anchor.current) {
        if (step.at && Date.now() - (lost ??= Date.now()) <= WAIT_MS) return 'moved';
        live.current.go(index + 1);
        return 'left';
      }
      lost = null;
      if (on === 'false' && anchor.current.dataset.on === 'true') {
        live.current.go(index + 1);
        return 'left';
      }
      on = anchor.current.dataset.on;
      setOff(on === 'false');
      const b = boxOf(anchor.current);
      const moved = !sameBox(last, b);
      if (moved) setBox((last = b));
      fitView();
      return moved || moving() ? 'moved' : 'still';
    };
    const tick = () => {
      frame = 0;
      const r = measure();
      if (r === 'left') return void (left = true);
      quiet = r === 'moved' ? 0 : quiet + 1;
      if (quiet < QUIET_FRAMES) frame = requestAnimationFrame(tick);
    };
    function wake() {
      quiet = 0;
      if (!left && !frame) frame = requestAnimationFrame(tick);
    }
    const changes = new MutationObserver(wake);
    changes.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    window.addEventListener('resize', wake);
    for (const e of WAKE_EVENTS) document.addEventListener(e, wake, { capture: true, passive: true });
    tick();
    return () => {
      cancelAnimationFrame(frame);
      changes.disconnect();
      sized.disconnect();
      window.removeEventListener('resize', wake);
      for (const e of WAKE_EVENTS) document.removeEventListener(e, wake, { capture: true });
    };
  }, [index]);

  // The card's size, before it paints: its place depends on it.
  useLayoutEffect(() => {
    const c = cardRef.current;
    if (c) setCard((p) => (sameSize(p, { width: c.offsetWidth, height: c.offsetHeight }) ? p : { width: c.offsetWidth, height: c.offsetHeight }));
  });

  useEffect(() => {
    if (shown) nextRef.current?.focus();
  }, [index, shown]);

  // Her box's line is read once it shows.
  useEffect(() => {
    if (!shown || step?.speaker !== 'her' || !voice) return;
    voice.say(fillKeys(step.text, saved));
    return () => voice.stop();
  }, [index, shown, voice]);

  // A click on the target moves on; the target still gets it, and what it opens is drawn before the next step is chosen.
  useEffect(() => {
    if (!step?.target) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onClick = (e: MouseEvent) => {
      if (e.target instanceof Node && anchor.current?.contains(e.target) && !anchor.current.dataset.on) {
        clearTimeout(timer);
        timer = setTimeout(() => live.current.go(index + 1));
      }
    };
    document.addEventListener('click', onClick, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('click', onClick, true);
    };
  }, [index]);

  // Esc is the tour's unless a dialog or menu is open over it that is not part of the tour (its card, or a popup holding the target).
  useEffect(() => {
    const over = () => [...document.querySelectorAll(OVERLAY)].some((el) => !el.closest('[data-closing], [data-guide-layer]') && !(anchor.current && el.contains(anchor.current)));
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || over()) return;
      e.preventDefault();
      e.stopPropagation();
      live.current.end();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  if (!step) return null;
  // A targeted step waits for its target's box before it shows.
  if (step.target != null && !box) return null;
  const frame = box && frameOf(box, step.shape === 'circle');
  const isHer = step.speaker === 'her';
  const who = isHer && her.name ? her.name : null;
  const tip = !isHer && frame ? placeTip(frame, card, view) : null;
  const pos = isHer ? placeHer(frame, card, view) : tip ?? { left: 0, top: 0 };
  const after = shownAfter(tour, index);
  const text = fillKeys(step.text, saved);

  return (
    <div className={styles.layer} data-guide-layer="">
      {frame ? (
        <div key={index} className={styles.ring} data-shape={step.shape ?? 'square'} style={at(frame)} aria-hidden="true">
          {step.gesture && <span className={styles.hand} data-gesture={step.gesture} />}
        </div>
      ) : (
        <div className={styles.dim} aria-hidden="true" />
      )}
      <div
        ref={cardRef}
        className={isHer ? styles.her : styles.card}
        data-theme="dark"
        data-guide-card={tour.id}
        data-side={tip?.side}
        role="dialog"
        aria-label={who ?? t('run.label')}
        tabIndex={-1}
        style={{ left: pos.left, top: pos.top, '--arrow': tip ? `${tip.arrow}px` : undefined } as CSSProperties}
      >
        {isHer && (
          <span className={styles.face}>
            <CharacterArt src={her.head} kind="head" w={56} h={56} />
          </span>
        )}
        <div className={styles.body}>
          <HudBrief pulse={index} heading={who ?? t('run.label')} count={`${passed + 1}/${passed + 1 + after}`}>{text}</HudBrief>
          <div className={styles.foot}>
            <Btn size="sm" variant="text" onClick={() => live.current.end()}>
              {t('common:actions.skip')}
            </Btn>
            <Btn ref={nextRef} size="sm" variant="primary" disabled={off} disabledReason={t('run.turnOn')} onClick={() => live.current.go(index + 1)}>
              {after === 0 ? t('common:actions.finish') : t('common:actions.next')}
            </Btn>
          </div>
        </div>
      </div>
    </div>
  );
}
