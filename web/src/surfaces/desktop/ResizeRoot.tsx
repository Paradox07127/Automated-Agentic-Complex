import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { ResizeAction, ResizeOverlayState } from '../../bridge/resize';
import { Btn, Slider } from '../../ui';
import { DeskRow, NoteLine, ValueBox } from './DeskPanel';
import panel from './DeskPanel.module.css';
import { useNote } from './hooks/useNote';
import { useOwnSize } from './hooks/useOwnSize';
import { useRegions } from './hooks/useRegions';
import { reasonText } from './reason';
import { BRACKET_OUTSET, panelBeside } from './resizeLayout';
import styles from './ResizeRoot.module.css';

/** The bracket's arms. */
const BRACKET_ARM = 7;
const PERCENT_MIN = 50;
/** The marked sizes over the 大小 slider, in percent; a dragged size this near one lands on it. */
const SIZE_STOPS = [75, 100, 125, 150], SNAP_WITHIN = 3;

/** `stack.html#/resize`: 调整大小. Native covers her screen with the page and owns her size and where she stands; the page draws
 *  the brackets round her and one small card beside her. Esc is 取消: her size and her line go back to before this session;
 *  Enter is 完成. */
export function ResizeRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const ref = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLElement>(null);
  const [state, setState] = useState<ResizeOverlayState | null>(null);
  const own = useOwnSize(box);
  const [guide, setGuide] = useState({ hover: false, focus: false });
  const [note, setNote] = useNote();
  // The last input on the 大小 slider was a key or the wheel: they step by 1 % and do not snap.
  const keyed = useRef(false);
  // Where the panel went once it had its size: her frame changes under a drag of 大小, and a panel that followed it would move
  // the slider away from the pointer.
  const placed = useRef<ReturnType<typeof panelBeside> | null>(null);
  const resize = getBridge().resize;
  useEffect(() => resize.onState(setState), []);
  const fail = (e: unknown) => setNote({ kind: 'err', text: t('resize.actionFailed', { reason: reasonText(e) }) });
  const act = (a: ResizeAction) => {
    setNote(null);
    void resize.act(a).then(() => a === 'restoreDefault' && setNote({ kind: 'ok', text: t('resize.restored') }), fail);
  };
  // The shell takes Esc itself once the panel has the keyboard and leaves Enter to the page, where a box keeps its own.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') act('cancel');
      else if (e.key === 'Enter' && !(e.target instanceof Element && e.target.closest('button, input'))) act('done');
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  useRegions(ref);

  if (!state) return <div ref={ref} className={styles.root} />;
  const { frame, ground, minGround, maxPercent } = state;
  const stops = SIZE_STOPS.filter((p) => p <= maxPercent);
  const page = { width: window.innerWidth, height: window.innerHeight };
  const at = placed.current ?? panelBeside(frame, page, { width: own.w, height: own.h });
  if (own.w > 0) placed.current = at;
  const percent = Math.round(state.scale * 100);
  const scaleTo = (p: number) => {
    setNote(null);
    void resize.set(p / 100).catch(fail);
  };
  const groundTo = (px: number) => {
    setNote(null);
    void resize.setGround(px).catch(fail);
  };
  const scale = { label: t('resize.size'), value: percent, min: PERCENT_MIN, max: maxPercent, unit: '%' };
  // In page points above the page's bottom; native stops her line at a third of the page too.
  const line = { label: t('resize.ground'), value: ground, min: Math.ceil(minGround), max: Math.floor(page.height / 3), unit: 'px' };
  return (
    <div ref={ref} className={styles.root} data-theme="dark">
      {(['topLeft', 'topRight', 'bottomLeft', 'bottomRight'] as const).map((c) => (
        <span key={c} aria-hidden="true" className={`${styles.bracket} ${styles[c]}`}
          style={{
            left: c.endsWith('Right') ? frame.x + frame.width + BRACKET_OUTSET - BRACKET_ARM : frame.x - BRACKET_OUTSET,
            top: c.startsWith('top') ? frame.y - BRACKET_OUTSET : frame.y + frame.height + BRACKET_OUTSET - BRACKET_ARM,
          }}
        />
      ))}
      {(guide.hover || guide.focus) && <i className={styles.ground} data-line="ground" aria-hidden="true" style={{ top: page.height - ground }} />}
      <section ref={box} className={panel.panel} data-region data-side={at.side} aria-label={t('resize.title')} style={{ left: at.x, top: at.y }}>
        <DeskRow
          label={scale.label}
          value={<ValueBox {...scale} onCommit={scaleTo} onNote={setNote} />}
          below={
            <div className={styles.scale} onKeyDownCapture={() => (keyed.current = true)} onWheelCapture={() => (keyed.current = true)} onPointerDownCapture={() => (keyed.current = false)}>
              <span className={styles.marks} data-marks aria-hidden="true">
                {stops.map((p) => (
                  <i key={p} data-on={p === percent || undefined} style={{ '--at': (p - PERCENT_MIN) / (maxPercent - PERCENT_MIN) } as CSSProperties}>
                    {p}
                  </i>
                ))}
              </span>
              <Slider {...scale} onChange={(p) => scaleTo((!keyed.current && stops.find((s) => Math.abs(s - p) <= SNAP_WITHIN)) || p)} />
            </div>
          }
        />
        <DeskRow
          label={line.label}
          value={<ValueBox {...line} onCommit={groundTo} onNote={setNote} />}
          role="group"
          aria-label={line.label}
          aria-description={t('resize.groundHint')}
          onPointerEnter={() => setGuide((g) => ({ ...g, hover: true }))}
          onPointerLeave={() => setGuide((g) => ({ ...g, hover: false }))}
          onFocus={() => setGuide((g) => ({ ...g, focus: true }))}
          onBlur={() => setGuide((g) => ({ ...g, focus: false }))}
        >
          <Slider {...line} onChange={groundTo} />
        </DeskRow>
        <NoteLine note={note} />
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
