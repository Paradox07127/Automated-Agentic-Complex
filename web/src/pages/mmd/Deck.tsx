import { useEffect, useEffectEvent, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DANCE_LOOPS, type DanceLoop } from '../../../../protocol/ui-bridge/dances.mts';
import { SPEED_MAX, SPEED_MIN, type PlayControl } from '../../../../protocol/ui-bridge/motion.mts';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';
import { getBridge, type MmdDetail, type MmdEntry, type PreviewPosition } from '../../bridge';
import { minSec } from '../../domain/time';
import { FINE_S, PlayKey, STEP_S, useActionTransport, useSeekBar } from '../../features/character/Transport';
import { SliderKey, useLevel, Volume, type Level } from '../../features/character/Volume';
import { presses } from '../../bridge/platformText';
import { useHotkeyLabels, useHotkeyNames } from '../../shell/hotkeys';
import { toast } from '../../shell/toast';
import { pageKeysOff } from '../../ui/overlay';
import { Btn, Icon, Menu, Slider, type IconName } from '../../ui';
import { GameSeg, type GameSegProps } from '../../ui/game';
import { Wave } from './Wave';
import styles from './Deck.module.css';

/** VMD's frame. */
const FRAME_S = 1 / 30;
/** The shortest part: the renderers refuse one under 0.2 s in single precision. */
const PART_S = 0.21;
/** What a handle stopped at PART_S may miss it by in floating point. */
const ROUND_S = 1e-6;
/** Reports a seek has not reached yet come within it. */
const SEEK_MS = 400;
const ONCE: ReadonlySet<string> = new Set(['hk_dance_play', 'hk_dance_previous', 'hk_dance_next', 'hk_dance_part_start', 'hk_dance_part_end']);

/** The part that repeats: from `a` to `b`, null until the user has set its end. */
interface Part { a: number; b: number | null }

const exact = (s: number) => {
  const cs = Math.round(s * 100);
  return `${minSec(Math.floor(cs / 100))}.${String(cs % 100).padStart(2, '0')}`;
};

/** On a 16 grid, in strokes. */
const LOOP_GLYPH: Record<DanceLoop, string> = {
  single: 'M2 8h9M8 5l3 3-3 3M14 4v8',
  off: 'M2 8h11M10 5l3 3-3 3',
  all: 'M3 7V5h9M10 3l2 2-2 2M13 9v2H4M6 13l-2-2 2-2',
  one: 'M2 7V4.500h8M8.500 2.500l2 2-2 2M9 11.500H3M5 9.500l-2 2 2 2M12.200 10l1.300-1v5',
  shuffle: 'M2 4h3l6 8h3M12 10l2 2-2 2M2 12h3l1.500-2M9 6l2-2h3M12 2l2 2-2 2',
};

interface DeckProps {
  entry: MmdEntry | undefined;
  detail: MmdDetail | null;
  /** The stage has this dance: the bar follows its playhead unless the desktop plays it. */
  previewing: boolean;
  onPreview: (c: PlayControl) => void;
  /** The desktop plays, or is about to. */
  desk: boolean;
  /** Why the desktop cannot play it. */
  off: string | null;
  loop: DanceLoop;
  onLoop: (loop: DanceLoop) => void;
  speed: number;
  onSpeed: (speed: number) => void;
  volume: Level | null;
  /** Where on the desktop she dances. */
  place: Pick<GameSegProps, 'options' | 'value' | 'onChange'> | null;
  onStep: (by: -1 | 1) => void;
  onFind: () => void;
  onPlay: () => void;
  onStop: () => void;
}

/** The player along the page's foot. */
export function Deck({ entry, ...p }: DeckProps) {
  const { t: tr } = useTranslation(['mmd', 'common', 'features']);
  const transport = useActionTransport(toast);
  const id = entry?.id;
  const desk = transport.progress?.id === id ? transport.progress : null;
  // The stage preview's last position; one of another dance (the load before, still reporting) is never shown.
  const [pos, setPos] = useState<PreviewPosition | null>(null);
  useEffect(() => {
    if (!p.previewing) return;
    const off = getBridge().avatar.preview.onPosition(setPos);
    return () => {
      off();
      setPos(null);
    };
  }, [p.previewing, id]);
  const stage = !desk && p.previewing && pos?.action === id ? pos : null;
  const total = desk?.durationS ?? stage?.duration ?? entry?.durationS ?? 0;
  const now = desk ? { t: desk.tS, paused: desk.paused } : stage ? { t: stage.t, paused: !stage.playing } : null;
  const control = (c: PlayControl) => (desk ? transport.control(c) : p.onPreview(c));
  const aimed = useRef({ at: 0, until: 0 });
  const seek = (at: number) => {
    aimed.current = { at, until: performance.now() + SEEK_MS };
    control({ op: 'seek', at });
  };
  const toggle = () => now && control({ op: now.paused ? 'resume' : 'pause' });
  // No position yet: the playhead stays at the start.
  const { t, dragging, bar } = useSeekBar(now && now.t, total, seek, toggle);
  /** Where she is, or where the seek before this one took her. */
  const here = () => (performance.now() < aimed.current.until ? aimed.current.at : t);
  const cuts = entry?.hasCamera && entry.useCamera ? p.detail?.camera?.cuts : undefined;
  const frame = (by: -1 | 1) => {
    if (!now) return;
    if (!now.paused) control({ op: 'pause' });
    seek(clamp((Math.round(here() / FRAME_S) + by) * FRAME_S, 0, total));
  };
  const cut = (by: -1 | 1) => {
    if (!now || !cuts) return;
    // Playing, she has gone on a little from the cut a press before took her to.
    const at = here(), slack = now.paused ? FRAME_S / 2 : 0.5;
    const to = by === 1 ? cuts.find((c) => c > at + FRAME_S / 2) : [0, ...cuts].findLast((c) => c < at - slack);
    if (to !== undefined) seek(to);
  };

  const [part, setPart] = useState<Part | null>(null);
  const [partOf, setPartOf] = useState(id);
  if (partOf !== id) {
    setPartOf(id);
    setPart(null);
  }
  const put = (next: Part | null) => {
    const [a, b] = [next?.a, next?.b];
    if (a !== undefined && b != null) control({ op: 'loop', part: [a, b] });
    else if (part?.b != null) control({ op: 'loop', part: null });
    setPart(next);
  };
  const setA = (at: number) => put({ a: at, b: part?.b != null && part.b - at > PART_S - ROUND_S ? part.b : null });
  const setB = (at: number) => at - (part?.a ?? 0) > PART_S - ROUND_S && put({ a: part?.a ?? 0, b: at });
  const nextMark = () => {
    if (part?.b != null) put(null);
    else if (part && here() - part.a >= PART_S) setB(here());
    else setA(here());
  };
  // The desktop, and a stage loaded again, start without it.
  const source = desk ? 'desk' : stage ? 'stage' : null;
  useEffect(() => {
    if (source !== null && part?.b != null) control({ op: 'loop', part: [part.a, part.b] });
  }, [source]);

  const names = useHotkeyNames(), labels = useHotkeyLabels();
  const by = (s: number) => () => now && seek(clamp(here() + s, 0, total));
  const paced = (s: number) => () => p.onSpeed(clamp(Math.round((p.speed + s) * 20) / 20, SPEED_MIN, SPEED_MAX));
  /** What each key of the player does; those of `ONCE` not again while they are held. */
  const acts: Record<string, () => unknown> = {
    hk_dance_play: toggle, hk_dance_previous: () => entry && p.onStep(-1), hk_dance_next: () => entry && p.onStep(1),
    hk_dance_back: by(-STEP_S), hk_dance_ahead: by(STEP_S), hk_dance_fine_back: by(-FINE_S), hk_dance_fine_ahead: by(FINE_S),
    hk_dance_frame_back: () => frame(-1), hk_dance_frame_ahead: () => frame(1), hk_dance_cut_back: () => cut(-1), hk_dance_cut_ahead: () => cut(1),
    hk_dance_start: () => now && seek(0), hk_dance_end: () => now && seek(total),
    hk_dance_part_start: () => now && setA(here()), hk_dance_part_end: () => now && setB(here()),
    hk_dance_slower: paced(-0.1), hk_dance_faster: paced(0.1),
  };
  const root = useRef<HTMLElement>(null);
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.defaultPrevented || pageKeysOff(e) || root.current!.closest('[hidden]')) return;
    const id = Object.keys(acts).find((k) => presses(e, names[k]));
    // Space presses the button in focus itself.
    if (!id || (e.key === ' ' && e.target instanceof Element && e.target.closest('button, a'))) return;
    e.preventDefault();
    if (!e.repeat || !ONCE.has(id)) acts[id]!();
  });
  useEffect(() => {
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const idle = now ? undefined : tr('timeline.notPlaying');
  const shots = cuts != null && cuts.length > 0;
  /** A title with its key. */
  const keyed = (label: string, id: string) => (labels[id] ? `${label} (${labels[id]})` : label);
  const key = (icon: IconName, label: string, id: string, off: boolean, onClick: (shift: boolean) => void, more?: string | false) => (
    <button type="button" className={styles.key} data-small={icon.startsWith('chev') || undefined} aria-label={label} title={more ? `${keyed(label, id)}\n${more}` : keyed(label, id)} disabled={off} onClick={(e) => onClick(e.shiftKey)}>
      <Icon name={icon} size={icon.startsWith('chev') ? 24 : 20} />
    </button>
  );
  return (
    <section ref={root} className={styles.deck} data-theme="dark" aria-label={tr('deck.aria')} data-source={desk ? 'desktop' : 'preview'}>
      <div
        className={styles.track}
        role="slider"
        tabIndex={now ? 0 : -1}
        aria-label={tr('timeline.progress')}
        aria-disabled={!now || undefined}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={Math.floor(t + 1e-6)}
        aria-valuetext={`${minSec(t)} / ${minSec(total)}`}
        title={idle}
        data-transport-bar=""
        data-seek={now ? '' : undefined}
        {...bar}
        onKeyDown={undefined}
      >
        <Wave t={t} rate={!now || now.paused || dragging ? 0 : desk?.rate ?? p.speed} total={total} loudness={p.detail?.lanes.loudness ?? null} />
        {cuts && entry?.hasCamera && entry.useCamera && total > 0 && (
          <span className={styles.cuts} data-cuts={cuts.length} aria-hidden="true">
            {cuts.map((c) => <i key={c} style={{ left: `${(c / total) * 100}%` }} />)}
          </span>
        )}
        {part && total > 0 && <PartMarks part={part} total={total} onA={setA} onB={setB} />}
        <i className={styles.head} aria-hidden="true" />
      </div>
      <div className={styles.about}>
        <div className={styles.line}>
          {entry && (
            <button type="button" className={styles.name} title={tr('deck.find')} onClick={p.onFind}>
              {entry.title}
            </button>
          )}
          <span className={styles.clock} aria-label={tr('timeline.clock')}>
            {`${now?.paused && t > 0 ? exact(t) : minSec(t)} / ${minSec(total)}`}
          </span>
        </div>
        <div className={styles.modes}>
          <span className={styles.loop}>
            <svg className={styles.glyph} viewBox="0 0 16 16" aria-hidden="true"><path d={LOOP_GLYPH[p.loop]} /></svg>
            <Menu
              label={tr('deck.loop')}
              trigger={{ className: styles.chip!, text: tr(`deck.loops.${p.loop}`), listLabel: tr('deck.loop') }}
              items={DANCE_LOOPS.map((loop) => ({ kind: 'item', label: tr(`deck.loops.${loop}`), radio: true, checked: loop === p.loop, onSelect: () => p.onLoop(loop) }))}
            />
          </span>
          <SliderKey slider={{ label: tr('deck.speed'), min: SPEED_MIN, max: SPEED_MAX, step: 0.05, defaultValue: 1, unit: '×', value: p.speed, onChange: p.onSpeed }}>
            {({ expanded, ...on }) => (
              <button type="button" className={styles.chip} aria-expanded={expanded} title={tr('deck.speed')} {...on}>
                {`${p.speed}×`}
              </button>
            )}
          </SliderKey>
          {p.volume && <Loud {...p.volume} />}
        </div>
      </div>
      <div className={styles.keys}>
        <button
          type="button"
          className={styles.ab}
          data-set={part ? (part.b === null ? 'a' : 'ab') : undefined}
          aria-label={tr('timeline.part')}
          aria-pressed={part?.b != null}
          title={part ? (part.b === null ? keyed(tr('timeline.partEnd'), 'hk_dance_part_end') : tr('timeline.partClear')) : keyed(tr('timeline.partStart'), 'hk_dance_part_start')}
          disabled={!now}
          onClick={nextMark}
        >
          <span>A</span>
          <span>B</span>
        </button>
        {key('prev', tr('deck.previous'), 'hk_dance_previous', !entry, () => p.onStep(-1))}
        {key('chevl', tr('timeline.frameBefore'), 'hk_dance_frame_back', !now, (shift) => (shift ? cut : frame)(-1), shots && keyed(tr('timeline.cutBefore'), 'hk_dance_cut_back'))}
        <span className={styles.go}>
          <PlayKey paused={now?.paused ?? true} disabled={!now} title={idle} onToggle={toggle} />
        </span>
        {key('chev', tr('timeline.frameAfter'), 'hk_dance_frame_ahead', !now, (shift) => (shift ? cut : frame)(1), shots && keyed(tr('timeline.cutAfter'), 'hk_dance_cut_ahead'))}
        {key('next', tr('deck.next'), 'hk_dance_next', !entry, () => p.onStep(1))}
      </div>
      <div className={styles.desk}>
        {p.place && (
          <span className={styles.place}>
            <GameSeg width="auto" label={tr('page.danceTrack')} {...p.place} />
          </span>
        )}
        {p.desk ? (
          <Btn variant="secondary" size="sm" onClick={p.onStop}>
            {tr('page.stopDesk')}
          </Btn>
        ) : (
          <Btn variant="primary" size="sm" tip={tr('page.danceOnly')} disabled={p.off != null} disabledReason={p.off ?? ''} onClick={p.onPlay}>
            {tr('page.playDesk')}
          </Btn>
        )}
      </div>
    </section>
  );
}

/** The music's level: its slider in the row, or behind its key where the row has no room. */
function Loud(level: Level) {
  const { t } = useTranslation('features');
  const { shown, set } = useLevel(level);
  return (
    <>
      <span className={styles.level}>
        <Icon name={shown === 0 ? 'muted' : 'sound'} size={16} />
        <Slider label={t('character.transport.volume')} min={0} max={100} unit="%" value={Math.round(shown * 100)} onChange={(v) => void set(v / 100)} />
      </span>
      <span className={styles.levelKey}>
        <Volume {...level} />
      </span>
    </>
  );
}

/** The part over the bar, with a handle at each end to drag. */
function PartMarks({ part, total, onA, onB }: { part: Part; total: number; onA: (at: number) => void; onB: (at: number) => void }) {
  const [drag, setDrag] = useState<{ end: 'a' | 'b'; at: number } | null>(null);
  const a = drag?.end === 'a' ? drag.at : part.a;
  const b = drag?.end === 'b' ? drag.at : part.b;
  const handle = (end: 'a' | 'b', at: number) => {
    const read = (e: PointerEvent<HTMLElement>) => {
      const r = e.currentTarget.parentElement!.getBoundingClientRect();
      const to = clamp((e.clientX - r.left) / r.width, 0, 1) * total;
      return end === 'a' ? Math.min(to, (b ?? total) - PART_S) : Math.max(to, a + PART_S);
    };
    return (
      <i
        className={styles.handle}
        data-end={end}
        style={{ '--f': at / total } as CSSProperties}
        aria-hidden="true"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.stopPropagation();
          e.currentTarget.setPointerCapture(e.pointerId);
          setDrag({ end, at });
        }}
        onPointerMove={(e) => {
          e.stopPropagation();
          if (drag) setDrag({ end, at: read(e) });
        }}
        onPointerUp={(e) => {
          e.stopPropagation();
          if (!drag) return;
          setDrag(null);
          (end === 'a' ? onA : onB)(read(e));
        }}
        onPointerCancel={() => setDrag(null)}
      >
        {end.toUpperCase()}
      </i>
    );
  };
  return (
    <>
      {b !== null && <i className={styles.part} style={{ left: `${(a / total) * 100}%`, width: `${((b - a) / total) * 100}%` }} aria-hidden="true" />}
      {handle('a', a)}
      {b !== null && handle('b', b)}
    </>
  );
}
