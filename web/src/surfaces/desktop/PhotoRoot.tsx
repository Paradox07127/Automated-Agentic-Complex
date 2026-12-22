import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { PhotoOverlayState } from '../../bridge/photo';
import { revealText } from '../../bridge/platformText';
import { bridgeFailure, failureText } from '../../domain/errorText';
import { Btn } from '../../ui';
import panel from './DeskPanel.module.css';
import { useNote } from './hooks/useNote';
import { useOwnSize } from './hooks/useOwnSize';
import { useRegions } from './hooks/useRegions';
import { placeUnder } from './resizeLayout';
import styles from './PhotoRoot.module.css';

/** The bar's distance from her figure. */
const BAR_GAP = 12;
const COPIED_MS = 2500;

/** Centred under her, above her when that leaves the page, kept inside the page. */
const barPosition = (anchor: PhotoOverlayState['anchor'], w: number, h: number) =>
  placeUnder(anchor, w, h, { gap: BAR_GAP, edge: 0, flipTop: anchor.y - BAR_GAP - h });

/** The round shutter key with 拍照 under it; `off` keeps it from shooting and says why on hover. */
function Shutter({ off, busy, onShoot }: { off: boolean; busy: boolean; onShoot: () => void }) {
  const { t } = useTranslation('surfaces');
  return (
    <button
      type="button"
      className={panel.shut}
      aria-label={t('photo.title')}
      aria-disabled={off || undefined}
      aria-busy={busy || undefined}
      title={off ? t('shared.noCapture') : undefined}
      onClick={onShoot}
    >
      <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true" focusable="false">
        <path fill="currentColor" d="M8.5 3h7l1.8 3H22v15H2V6h4.7zM12 8.5a4.8 4.8 0 1 0 0 9.6 4.8 4.8 0 0 0 0-9.6zm0 2.3a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5z" />
      </svg>
      <span className={panel.lbl} aria-hidden="true">
        {t('photo.title')}
      </span>
    </button>
  );
}

interface Shot {
  busy: boolean;
  /** The saved file's name. */
  file: string | null;
  error: string | null;
}

const NO_SHOT: Shot = { busy: false, file: null, error: null };

/** A transparent capture of her through `photo.capture`: the last result, `take` and `clear`. */
function useCapture(off: boolean) {
  const { t } = useTranslation('surfaces');
  const [shot, setShot] = useState<Shot>(NO_SHOT);
  const take = () => {
    if (off || shot.busy) return;
    setShot({ busy: true, file: null, error: null });
    getBridge()
      .photo.capture()
      .then(
        (r) => setShot({ busy: false, file: r.file, error: null }),
        (e: unknown) => setShot({ busy: false, file: null, error: t('photo.failed', { reason: captureFailure(e) }) }),
      );
  };
  /** The renderer's refusal comes as the detail of a `failed` (renderer/link.ts capture). */
  const captureFailure = (e: unknown): string => {
    const f = bridgeFailure(e);
    if (f.code === 'not_implemented' || f.detail === 'unsupported') return t('photo.unsupported');
    if (f.detail === 'busy') return t('photo.busy');
    if (f.detail === 'timeout') return t('photo.noResponse');
    return failureText({ status: 0, ...f }).text;
  };
  return { shot, take, clear: () => setShot(NO_SHOT) };
}

/** `stack.html#/photo`: 拍照 in one small dark bar under her: the round shutter, the last result (已保存 with 拷贝 and the file
 *  manager, or why it failed) and 关闭. Native covers her screen with the page while it is open; Esc, 关闭 and a press outside
 *  the bar close it. */
export function PhotoRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const ref = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLElement>(null);
  const [state, setState] = useState<PhotoOverlayState | null>(null);
  const size = useOwnSize(bar);
  const [note, setNote] = useNote<'copied' | 'error'>('copied', COPIED_MS);
  const { shot, take, clear } = useCapture(!state?.capture);
  /** Why 关闭 or Esc did not close the bar, in the result's place. */
  const [closeFailed, setCloseFailed] = useState<string | null>(null);
  const close = () => {
    setCloseFailed(null);
    void getBridge()
      .photo.close()
      .catch((e: unknown) => setCloseFailed(t('photo.closeFailed', { reason: failureText({ status: 0, ...bridgeFailure(e) }).text })));
  };
  const closeRef = useRef(close);
  closeRef.current = close;
  // Each opening pushes a state and starts without a result.
  useEffect(
    () =>
      getBridge().photo.onState((s) => {
        setState(s);
        setNote(null);
        setCloseFailed(null);
        clear();
      }),
    [],
  );
  // The shell takes Esc itself once the panel has the keyboard; this covers the page when the key reaches it.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      closeRef.current();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  useRegions(ref);

  if (!state) return <div ref={ref} className={styles.root} />;
  const off = !state.capture;
  const file = shot.file;
  const shoot = () => {
    setNote(null);
    setCloseFailed(null);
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
          {closeFailed ?? (shot.busy ? (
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
          ))}
        </div>
        <Btn size="sm" variant="secondary" kbd="esc" onClick={close}>
          {t('common:actions.close')}
        </Btn>
      </section>
    </div>
  );
}
