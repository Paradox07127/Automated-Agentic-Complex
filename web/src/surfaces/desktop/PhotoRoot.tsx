import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { PhotoOverlayState } from '../../bridge/photo';
import { revealText } from '../../bridge/platformText';
import { bridgeFailure } from '../../domain/errorText';
import { Btn } from '../../ui';
import panel from './DeskPanel.module.css';
import { useNote } from './hooks/useNote';
import { useOwnSize } from './hooks/useOwnSize';
import { useRegions } from './hooks/useRegions';
import { reasonText } from './reason';
import { placeUnder } from './resizeLayout';
import styles from './PhotoRoot.module.css';

/** The bar's distance from her figure. */
const BAR_GAP = 12;

/** The last capture: under way, the saved file's name, or why it failed. */
type Shot = { busy: true } | { file: string } | { error: string } | null;

/** `stack.html#/photo`: 拍照 in one small dark bar under her: the round shutter, the last result and 关闭. Native covers her
 *  screen with the page while it is open; Esc, 关闭 and a press outside the bar close it. */
export function PhotoRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const ref = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLElement>(null);
  const [state, setState] = useState<PhotoOverlayState | null>(null);
  const size = useOwnSize(bar);
  const [note, setNote] = useNote();
  const [shot, setShot] = useState<Shot>(null);
  const [closeFailed, setCloseFailed] = useState<string | null>(null);
  const photo = getBridge().photo;
  const close = () => {
    setCloseFailed(null);
    void photo.close().catch((e: unknown) => setCloseFailed(t('photo.closeFailed', { reason: reasonText(e) })));
  };
  // Each opening pushes a state and starts without a result.
  useEffect(
    () =>
      photo.onState((s) => {
        setState(s);
        setNote(null);
        setCloseFailed(null);
        setShot(null);
      }),
    [],
  );
  // The shell takes Esc itself once the panel has the keyboard; this covers the page when the key reaches it.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      close();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  useRegions(ref);

  if (!state) return <div ref={ref} className={panel.cover} />;
  const off = !state.capture;
  const busy = shot !== null && 'busy' in shot;
  const shoot = () => {
    setNote(null);
    setCloseFailed(null);
    if (off || busy) return;
    setShot({ busy: true });
    void photo.capture().then(setShot, (e: unknown) => {
      // The renderer's refusal comes as the detail of a `failed`.
      const { code, detail } = bridgeFailure(e);
      const reason = code === 'not_implemented' || detail === 'unsupported' ? t('photo.unsupported')
        : detail === 'busy' ? t('photo.busy') : detail === 'timeout' ? t('photo.noResponse') : reasonText(e);
      setShot({ error: t('photo.failed', { reason }) });
    });
  };
  const copy = () => {
    setNote(null);
    void photo.copy().then(
      () => setNote({ kind: 'ok', text: t('photo.copied') }),
      (e: unknown) => setNote({ kind: 'err', text: t('photo.copyFailed', { reason: reasonText(e) }) }),
    );
  };
  const reveal = () => {
    setNote(null);
    void photo.reveal().catch((e: unknown) => setNote({ kind: 'err', text: t('photo.revealFailed', { reason: reasonText(e) }) }));
  };
  const place = placeUnder(state.anchor, size.w, size.h, { gap: BAR_GAP, edge: 0, flipTop: state.anchor.y - BAR_GAP - size.h });
  return (
    <div ref={ref} className={panel.cover} data-theme="dark">
      <section ref={bar} className={`${panel.panel} ${styles.bar}`} data-region aria-label={t('photo.title')} style={place}>
        <button type="button" className={panel.shut} aria-label={t('photo.title')} aria-disabled={off || undefined} aria-busy={busy || undefined}
          title={off ? t('shared.noCapture') : undefined} onClick={shoot}>
          <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true" focusable="false">
            <path fill="currentColor" d="M8.5 3h7l1.8 3H22v15H2V6h4.7zM12 8.5a4.8 4.8 0 1 0 0 9.6 4.8 4.8 0 0 0 0-9.6zm0 2.3a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5z" />
          </svg>
          <span className={panel.lbl} aria-hidden="true">
            {t('photo.title')}
          </span>
        </button>
        <div className={styles.result} role="status">
          {closeFailed ?? (busy ? (
            t('photo.capturing')
          ) : shot && 'file' in shot ? (
            <>
              <b title={shot.file}>{t('photo.saved')}</b>
              <span className={styles.acts}>
                <Btn size="sm" variant="secondary" onClick={copy}>
                  {t('photo.copy')}
                </Btn>
                <Btn size="sm" variant="secondary" onClick={reveal}>
                  {revealText(t('photo.reveal'))}
                </Btn>
              </span>
              {note && (
                <p className={note.kind === 'err' ? panel.err : panel.note} role={note.kind === 'err' ? 'alert' : undefined}>
                  {note.text}
                </p>
              )}
            </>
          ) : shot && 'error' in shot ? shot.error : off ? t('shared.noCapture') : null)}
        </div>
        <Btn size="sm" variant="secondary" kbd="esc" onClick={close}>
          {t('common:actions.close')}
        </Btn>
      </section>
    </div>
  );
}
