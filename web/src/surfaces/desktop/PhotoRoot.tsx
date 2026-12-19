import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { PhotoOverlayState } from '../../bridge/photo';
import { revealText } from '../../bridge/platformText';
import { bridgeFailure, failureText } from '../../domain/errorText';
import { Btn } from '../../ui';
import { Shutter, useCapture } from './DeskPanel';
import panel from './DeskPanel.module.css';
import { useRegions } from './hooks/useRegions';
import styles from './PhotoRoot.module.css';

/** The bar's distance from her figure. */
const BAR_GAP = 12;
const COPIED_MS = 2500;

/** Centred under her, above her when that leaves the page, kept inside the page. */
function barPosition(anchor: PhotoOverlayState['anchor'], w: number, h: number) {
  let top = anchor.y + anchor.height + BAR_GAP;
  if (top + h > window.innerHeight) top = anchor.y - BAR_GAP - h;
  return {
    left: Math.min(Math.max(anchor.x + anchor.width / 2 - w / 2, 0), window.innerWidth - w),
    top: Math.min(Math.max(top, 0), window.innerHeight - h),
  };
}

/** `stack.html#/photo`: 拍照 in one small dark bar under her: the round shutter, the last result (已保存 with 拷贝 and the file
 *  manager, or why it failed) and 关闭. Native covers her screen with the page while it is open; Esc, 关闭 and a press outside
 *  the bar close it. */
export function PhotoRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const ref = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLElement>(null);
  const [state, setState] = useState<PhotoOverlayState | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [note, setNote] = useState<{ kind: 'copied' | 'error'; text: string } | null>(null);
  const { shot, take, clear } = useCapture(!state?.capture);
  // Each opening pushes a state and starts without a result.
  useEffect(
    () =>
      getBridge().photo.onState((s) => {
        setState(s);
        setNote(null);
        clear();
      }),
    [],
  );
  useEffect(() => {
    if (note?.kind !== 'copied') return;
    const timer = setTimeout(() => setNote(null), COPIED_MS);
    return () => clearTimeout(timer);
  }, [note]);
  // The shell takes Esc itself once the panel has the keyboard; this covers the page when the key reaches it.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      void getBridge().photo.close().catch(() => {});
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  useRegions(ref);
  useLayoutEffect(() => {
    const el = bar.current;
    if (el && (el.offsetWidth !== size.w || el.offsetHeight !== size.h)) setSize({ w: el.offsetWidth, h: el.offsetHeight });
  });

  if (!state) return <div ref={ref} className={styles.root} />;
  const off = !state.capture;
  const file = shot.file;
  const shoot = () => {
    setNote(null);
    take();
  };
  const copy = () => {
    setNote(null);
    void getBridge()
      .photo.copy()
      .then(
        () => setNote({ kind: 'copied', text: t('photo.copied') }),
        (e: unknown) => setNote({ kind: 'error', text: t('photo.copyFailed', { reason: failureText({ status: 0, ...bridgeFailure(e) }).text }) }),
      );
  };
  const reveal = () => {
    setNote(null);
    void getBridge()
      .photo.reveal()
      .catch((e: unknown) => setNote({ kind: 'error', text: t('photo.revealFailed', { reason: failureText({ status: 0, ...bridgeFailure(e) }).text }) }));
  };
  return (
    <div ref={ref} className={styles.root} data-theme="dark">
      <section ref={bar} className={`${panel.panel} ${styles.bar}`} data-region aria-label={t('photo.title')} style={barPosition(state.anchor, size.w, size.h)}>
        <Shutter off={off} busy={shot.busy} onShoot={shoot} />
        <div className={styles.result} role="status">
          {shot.busy ? (
            t('photo.capturing')
          ) : file ? (
            <>
              <b title={file}>{t('photo.saved')}</b>
              <span className={styles.acts}>
                <Btn size="sm" variant="secondary" onClick={copy}>
                  {t('photo.copy')}
                </Btn>
                <Btn size="sm" variant="secondary" onClick={reveal}>
                  {revealText(t('photo.reveal'))}
                </Btn>
              </span>
              {note && (
                <p className={note.kind === 'error' ? panel.err : panel.note} role={note.kind === 'error' ? 'alert' : undefined}>
                  {note.text}
                </p>
              )}
            </>
          ) : (
            (shot.error ?? (off ? t('shared.noCapture') : null))
          )}
        </div>
        <Btn size="sm" variant="secondary" kbd="esc" onClick={() => void getBridge().photo.close().catch(() => {})}>
          {t('common:actions.close')}
        </Btn>
      </section>
    </div>
  );
}
