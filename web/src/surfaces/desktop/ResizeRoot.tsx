import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type Region } from '../../bridge';
import type { ResizeAction, ResizeOverlayState } from '../../bridge/resize';
import { bridgeFailure, failureText } from '../../domain/errorText';
import { Btn, Slider } from '../../ui';
import { DeskRow, ValueBox } from './DeskPanel';
import panel from './DeskPanel.module.css';
import { useRegions } from './hooks/useRegions';
import { BRACKET_OUTSET, CORNERS, type Corner, isRight, isTop, panelBeside, SIZE_STOPS, snapPercent } from './resizeLayout';
import styles from './ResizeRoot.module.css';

/** The bracket's arms. */
const BRACKET_ARM = 7;
const PERCENT_MIN = 50;
const NOTE_MS = 2500;

function bracketStyle(c: Corner, f: Region) {
  return {
    left: isRight(c) ? f.x + f.width + BRACKET_OUTSET - BRACKET_ARM : f.x - BRACKET_OUTSET,
    top: isTop(c) ? f.y - BRACKET_OUTSET : f.y + f.height + BRACKET_OUTSET - BRACKET_ARM,
  };
}

/** The farthest standing line above the page's bottom or below it, in page points: a third of the page, where native stops her line too. */
const groundMax = (pageHeight: number) => Math.floor(pageHeight / 3);

/** `stack.html#/resize`: 调整大小. Native covers her screen with the page and owns her size and where she stands; the page draws
 *  the brackets round her and one small card beside her: 大小 (box; slider under its marks, a drag near one lands on it) and
 *  地面高度 (slider, box, the dashed line across the page while it is edited), then 恢复默认 / 取消 / 完成. 大小 ends at the
 *  largest size the shell says it shows her at. Esc is 取消: her
 *  size and her line go back to before this session; Enter is 完成. */
export function ResizeRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const ref = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLElement>(null);
  const [state, setState] = useState<ResizeOverlayState | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [guide, setGuide] = useState({ hover: false, focus: false });
  const [note, setNote] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  // The last input on the 大小 slider was a key: keys step by 1 % and do not snap.
  const keyed = useRef(false);
  // Where the panel went once it had its size: her frame changes under a drag of 大小, and a panel that followed it would move
  // the slider away from the pointer.
  const placed = useRef<ReturnType<typeof panelBeside> | null>(null);
  useEffect(() => getBridge().resize.onState(setState), []);
  useEffect(() => {
    if (note?.kind !== 'ok') return;
    const timer = setTimeout(() => setNote(null), NOTE_MS);
    return () => clearTimeout(timer);
  }, [note]);
  const fail = (e: unknown) => setNote({ kind: 'err', text: t('resize.actionFailed', { reason: failureText({ status: 0, ...bridgeFailure(e) }).text }) });
  const act = (a: ResizeAction) => {
    setNote(null);
    void getBridge()
      .resize.act(a)
      .then(() => {
        if (a === 'restoreDefault') setNote({ kind: 'ok', text: t('resize.restored') });
      }, fail);
  };
  // The shell takes Esc itself once the panel has the keyboard and leaves Enter to the page, where a box keeps its own.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        act('cancel');
      } else if (e.key === 'Enter' && !(e.target instanceof Element && e.target.closest('button, input'))) {
        e.preventDefault();
        act('done');
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  useRegions(ref);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && (el.offsetWidth !== size.width || el.offsetHeight !== size.height)) setSize({ width: el.offsetWidth, height: el.offsetHeight });
  });
  const resize = getBridge().resize;

  if (!state) return <div ref={ref} className={styles.root} />;
  const { frame, ground, maxPercent } = state;
  const stops = SIZE_STOPS.filter((p) => p <= maxPercent);
  const page = { width: window.innerWidth, height: window.innerHeight };
  if (!placed.current && size.width > 0) placed.current = panelBeside(frame, page, size);
  const at = placed.current ?? panelBeside(frame, page, size);
  const percent = Math.round(state.scale * 100);
  const top = groundMax(page.height);
  const scaleTo = (p: number) => {
    setNote(null);
    void resize.set(p / 100).catch(fail);
  };
  const groundTo = (px: number) => {
    setNote(null);
    void resize.setGround(px).catch(fail);
  };
  const sizeLabel = t('resize.size'), groundLabel = t('resize.ground');
  return (
    <div ref={ref} className={styles.root} data-theme="dark">
      {CORNERS.map((c) => (
        <span key={c} aria-hidden="true" className={`${styles.bracket} ${styles[c]}`} style={bracketStyle(c, frame)} />
      ))}
      {(guide.hover || guide.focus) && <i className={styles.ground} data-line="ground" aria-hidden="true" style={{ top: page.height - ground }} />}
      <section ref={box} className={panel.panel} data-region data-side={at.side} aria-label={t('resize.title')} style={{ left: at.x, top: at.y }}>
        <DeskRow
          label={sizeLabel}
          value={<ValueBox label={sizeLabel} value={percent} min={PERCENT_MIN} max={maxPercent} unit="%" onCommit={scaleTo} />}
          below={
            <div className={styles.scale} onKeyDownCapture={() => (keyed.current = true)} onPointerDownCapture={() => (keyed.current = false)}>
              <span className={styles.marks} data-marks aria-hidden="true">
                {stops.map((p) => (
                  <i key={p} data-on={p === percent || undefined} style={{ '--at': (p - PERCENT_MIN) / (maxPercent - PERCENT_MIN) } as CSSProperties}>
                    {p}
                  </i>
                ))}
              </span>
              <Slider label={sizeLabel} min={PERCENT_MIN} max={maxPercent} value={percent} unit="%" onChange={(p) => scaleTo(keyed.current ? p : snapPercent(p, stops))} />
            </div>
          }
        />
        <DeskRow
          label={groundLabel}
          value={<ValueBox label={groundLabel} value={ground} min={-top} max={top} unit="px" onCommit={groundTo} />}
          role="group"
          aria-label={groundLabel}
          aria-description={t('resize.groundHint')}
          onPointerEnter={() => setGuide((g) => ({ ...g, hover: true }))}
          onPointerLeave={() => setGuide((g) => ({ ...g, hover: false }))}
          onFocus={() => setGuide((g) => ({ ...g, focus: true }))}
          onBlur={() => setGuide((g) => ({ ...g, focus: false }))}
        >
          <Slider label={groundLabel} min={-top} max={top} value={ground} unit="px" onChange={groundTo} />
        </DeskRow>
        {note && (
          <p className={note.kind === 'err' ? panel.err : panel.note} role={note.kind === 'err' ? 'alert' : 'status'}>
            {note.text}
          </p>
        )}
        <div className={panel.foot}>
          <Btn size="sm" variant="secondary" onClick={() => act('restoreDefault')}>
            {t('common:actions.resetToDefault')}
          </Btn>
          <Btn size="sm" variant="secondary" kbd="esc" onClick={() => act('cancel')}>
            {t('common:actions.cancel')}
          </Btn>
          <Btn size="sm" variant="primary" onClick={() => act('done')}>
            {t('common:actions.finish')}
          </Btn>
        </div>
      </section>
    </div>
  );
}
