import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, CharacterArt } from '../ui';
import { anchorOf, boxOf, fillKeys, nextStep, placeHer, placeTip, shownAfter, type Box } from './engine';
import type { Narrator } from './narrate';
import type { GuideTour } from './tours';
import { navigate } from '../shell/nav';
import { HudBrief } from '../ui/game';
import styles from './Guide.module.css';

/** A strong step without a target takes a click anywhere only this long after it opens, so a click meant for the last step does not skip it. */
const ARM_MS = 600;

/** A strong step whose target is not on screen (a pane still opening after the click that moved on) waits this long before the tour ends. */
export const WAIT_MS = 1500;

/** What ui/overlay.ts's overlayOpen counts as open over the page; that check would count the tour's own card. */
const OVER = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="listbox"][data-overlay]';

/** Room between a target and its frame. */
const PAD = 6;

/** Frames a targeted step goes on measuring after its target last moved. */
const QUIET_FRAMES = 10;

/** Document events that may move a target without a DOM change; MutationObserver, resize and ResizeObserver catch the rest. */
const WAKE_EVENTS = ['scroll', 'load', 'transitionrun', 'animationstart'] as const;

/** A finite animation or transition is playing (or in its delay): it may move the target with no event while it runs. */
const moving = () => document.getAnimations?.().some((a) => a.playState === 'running' && a.effect?.getComputedTiming().iterations !== Infinity) ?? false;

export type GuideEnd = 'done' | 'skip' | 'missing';

interface GuideRunProps {
  tour: GuideTour;
  /** settings.read's saved values, for `{key:…}` in the text. */
  saved: Readonly<Record<string, unknown>>;
  /** The current character, who speaks in her box. */
  her: { name: string; head?: string | undefined };
  /** Reads her lines aloud; null keeps her silent. */
  voice: Narrator | null;
  /** `done` after the last step, `skip` on 跳过 or Esc, `missing` when a strong tour lost its target. */
  onEnd: (how: GuideEnd) => void;
}

type Size = { width: number; height: number };

const sameBox = (a: Box | null, b: Box) => a != null && a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
const sameSize = (a: Size, b: Size) => a.width === b.width && a.height === b.height;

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
  const strong = tour.kind === 'strong';
  // The step it opened at: a strong tour's title and count start there.
  const [first] = useState(() => nextStep(tour, 0));
  const [index, setIndex] = useState(first);
  // The weak steps already shown before this one: the count leaves out the steps passed over.
  const [passed, setPassed] = useState(0);
  const step = index >= 0 ? tour.steps[index] : undefined;
  const [box, setBox] = useState<Box | null>(null);
  const [card, setCard] = useState<Size>({ width: 0, height: 0 });
  const [view, setView] = useState<Size>({ width: window.innerWidth, height: window.innerHeight });
  const [armed, setArmed] = useState(false);
  // A framed feature switch's `data-guide-switch`: 'on' or 'off' as saved, null for any other target.
  const [sw, setSw] = useState<string | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const anchor = useRef<HTMLElement | null>(null);
  const ended = useRef(false);

  const end = (how: GuideEnd) => {
    if (ended.current) return;
    ended.current = true;
    onEnd(how);
  };
  const go = (from: number) => {
    if (strong) {
      if (from < tour.steps.length) setIndex(from);
      else end('done');
      return;
    }
    const n = nextStep(tour, from);
    if (n < 0) return end('done');
    setIndex(n);
    setPassed((p) => p + 1);
  };
  const live = useRef({ go, end });
  live.current = { go, end };

  // Focus returns where it was when the tour ends.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    if (index < 0) live.current.end(strong ? 'missing' : 'done');
    return () => {
      if (before?.isConnected) before.focus();
    };
  }, []);

  // The frame and the card follow the target as the window resizes, the page scrolls or the target moves: measured on the
  // frames after such a change, until the target has stood still for QUIET_FRAMES.
  useLayoutEffect(() => {
    if (!step) return;
    if (step.at) navigate(step.at);
    anchor.current = null;
    setBox(null);
    setSw(null);
    const fitView = () => setView((p) => (sameSize(p, { width: window.innerWidth, height: window.innerHeight }) ? p : { width: window.innerWidth, height: window.innerHeight }));
    const { target } = step;
    if (!target) {
      fitView();
      window.addEventListener('resize', fitView);
      return () => window.removeEventListener('resize', fitView);
    }
    let frame = 0;
    let quiet = 0;
    let left = false;
    let last: Box | null = null;
    let lost: number | null = null;
    let wasOff = false;
    const sized = new ResizeObserver(() => wake());
    // 'moved' keeps measuring on the next frame; 'left' when the step moved on or the tour ended.
    const measure = (): 'moved' | 'still' | 'left' => {
      if (!anchor.current?.isConnected || anchor.current.closest('[data-page-exit]')) {
        anchor.current = anchorOf(target);
        anchor.current?.scrollIntoView({ block: 'nearest' });
        if (anchor.current) sized.observe(anchor.current);
      }
      if (!anchor.current) {
        if (!strong) {
          live.current.go(index + 1);
          return 'left';
        }
        if (Date.now() - (lost ??= Date.now()) <= WAIT_MS) return 'moved';
        live.current.end('missing');
        return 'left';
      }
      lost = null;
      const b = boxOf(anchor.current);
      const moved = !sameBox(last, b);
      if (moved) setBox((last = b));
      // A switch turned on here moves on once that is saved; the step stays while the save runs.
      const s = anchor.current.getAttribute('data-guide-switch');
      if (s === 'on' && wasOff) {
        live.current.go(index + 1);
        return 'left';
      }
      wasOff ||= s === 'off';
      setSw(s);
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

  // The card shows once its target's box is known: focus goes to it then.
  const shown = step != null && (step.target == null || box != null);
  useEffect(() => {
    if (shown) (strong && (!step?.next || sw === 'off') ? cardRef.current : nextRef.current)?.focus();
  }, [index, shown, sw]);

  // Her box's line is read once it shows.
  useEffect(() => {
    if (!shown || step?.speaker !== 'her' || !voice) return;
    voice.say(fillKeys(step.text, saved));
    return () => voice.stop();
  }, [index, shown, voice]);

  useEffect(() => {
    if (!step) return;
    setArmed(false);
    const t = setTimeout(() => setArmed(true), ARM_MS);
    return () => clearTimeout(t);
  }, [index]);

  // A click on the target moves on, except on a feature switch, which moves on once saved on; the target still gets it.
  useEffect(() => {
    if (!step?.target) return;
    const onClick = (e: MouseEvent) => {
      if (e.target instanceof Node && anchor.current?.contains(e.target) && !anchor.current.hasAttribute('data-guide-switch')) live.current.go(index + 1);
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [index]);

  // Esc is the tour's unless a dialog or menu is open over it that is not part of the tour (its card, or a popup holding the target).
  useEffect(() => {
    const over = () => [...document.querySelectorAll(OVER)].some((el) => !el.closest('[data-closing], [data-guide-layer]') && !(anchor.current && el.contains(anchor.current)));
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || over()) return;
      e.preventDefault();
      e.stopPropagation();
      live.current.end('skip');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  if (!step) return null;
  const aimed = step.target != null;
  // A targeted step waits for its target's box before it shows.
  if (aimed && !box) return null;
  const frame = box && frameOf(box, step.shape === 'circle');
  const isHer = step.speaker === 'her';
  const who = isHer && her.name ? her.name : null;
  const tip = !isHer && frame ? placeTip(frame, card, view) : null;
  const pos = isHer ? placeHer(frame, card, view) : tip ?? { left: 0, top: 0 };
  const last = strong ? index === tour.steps.length - 1 : nextStep(tour, index + 1) < 0;
  const count = strong ? `${index - first + 1}/${tour.steps.length - first}` :`${passed + 1}/${passed + 1 + shownAfter(tour, index)}`;
  // A framed feature switch offers 下一步 only while the feature is on.
  const button = !strong || (step.next === true && sw !== 'off');
  const text = fillKeys(step.text, saved);
  // A strong step without a target goes on with a click anywhere once armed.
  const anywhere = strong && !aimed ? () => armed && live.current.go(index + 1) : undefined;

  return (
    <div className={styles.layer} data-guide-layer={tour.kind}>
      {frame ? (
        <div key={index} className={styles.ring} data-shape={step.shape ?? 'square'} style={at(frame)} aria-hidden="true">
          {step.gesture && <span className={styles.hand} data-gesture={step.gesture} />}
        </div>
      ) : (
        <div className={styles.dim} aria-hidden="true" />
      )}
      {strong && (frame ? <Blockers hole={frame} view={view} /> : <div className={`${styles.block} ${styles.all}`} data-guide-block="" onClick={anywhere} aria-hidden="true" />)}
      {strong && tour.title && index === first && (
        <div className={styles.title} data-theme="dark" aria-hidden="true">
          <span>{tour.title}</span>
        </div>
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
          <HudBrief pulse={index} heading={who ?? t('run.label')} count={count}>{text}</HudBrief>
          <div className={styles.foot}>
            {strong && <span className={styles.hint}>{button ? '' : aimed ? t('run.aimed') : armed ? t('run.armed') : ''}</span>}
            <Btn size="sm" variant="text" kbd="esc" onClick={() => live.current.end('skip')}>
              {t('common:actions.skip')}
            </Btn>
            {button && (
              <Btn ref={nextRef} size="sm" variant="primary" onClick={() => live.current.go(index + 1)}>
                {last ? t('common:actions.finish') : t('common:actions.next')}
              </Btn>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** A strong step's four click-catchers round the frame: only the framed target takes clicks. */
function Blockers({ hole, view }: { hole: Box; view: Size }) {
  const right = hole.left + hole.width;
  const bottom = hole.top + hole.height;
  const parts: Box[] = [
    { left: 0, top: 0, width: view.width, height: Math.max(0, hole.top) },
    { left: 0, top: bottom, width: view.width, height: Math.max(0, view.height - bottom) },
    { left: 0, top: hole.top, width: Math.max(0, hole.left), height: hole.height },
    { left: right, top: hole.top, width: Math.max(0, view.width - right), height: hole.height },
  ];
  return (
    <>
      {parts.map((p, i) => (
        <div key={i} className={styles.block} style={at(p)} data-guide-block="" aria-hidden="true" />
      ))}
    </>
  );
}
