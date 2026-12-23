import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import i18next from '../../i18n';
import { toast as pushToast } from '../../shell/toast';
import { Btn, OverlayPortal, pickTracks, useGameClip, useOverlayFocus } from '../../ui';
import { failure } from './api';
import { useSettings } from './ctx';
import type { ConfirmSpec } from './model';
import styles from './SettingsOverlays.module.css';

const POPUP_IN = pickTracks(gameClips.popupIn, ['blur', 'band', 'warning', 'btns']);

/** The settings page's confirms on the white paper card; `model.notify` toasts go to the shell's queue. */
export function SettingsOverlays() {
  const { model } = useSettings();
  const { confirm, toast, notify } = model;

  useEffect(() => {
    if (!toast) return;
    pushToast(toast.message, {
      severity: toast.severity,
      persistent: toast.persistent,
      action: toast.action ?? (toast.persistent ? { label: i18next.t('settings:overlays.gotIt') } : undefined),
    });
    notify(null);
  }, [toast, notify]);

  if (!confirm) return null;
  return (
    <OverlayPortal>
      {/* Closes only the confirm it was opened for. */}
      <Paper key={confirm.title} spec={confirm} onClose={() => model.ask((c) => (c?.title === confirm.title ? null : c))} />
    </OverlayPortal>
  );
}

/** The confirm strip. Opens on 取消, so Enter cancels; while the confirmed action runs it cannot be dismissed. */
function Paper({ spec, onClose }: { spec: ConfirmSpec; onClose: () => void }) {
  const { model } = useSettings();
  const { t } = useTranslation(['settings', 'common']);
  const [busy, setBusy] = useState(false);
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const veil = useRef<HTMLDivElement>(null);
  useGameClip(POPUP_IN, veil, { autoplay: true });
  const dismiss = () => {
    if (busy) return;
    spec.onCancel?.();
    onClose();
  };
  const trap = useOverlayFocus(panel, dismiss);
  const run = async () => {
    setBusy(true);
    try {
      await spec.onConfirm();
    } catch (e) {
      model.notify({ message: t('overlays.failed', { action: spec.confirmLabel, reason: failure(e).reason }), severity: 'danger', persistent: true });
    } finally {
      setBusy(false);
      onClose();
    }
  };
  return (
    <div
      ref={veil}
      className={styles.veil}
      data-g="blur"
      data-stub="SettingsConfirm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) dismiss();
      }}
    >
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} data-theme="light" data-danger={spec.danger || undefined} className={styles.paper} data-g="band" onKeyDown={trap}>
        <p role={spec.warning ? 'alert' : undefined} className={styles.warning} data-g="warning">
          {spec.warning}
        </p>
        <h2 id={titleId} className={styles.title}>
          {spec.title}
        </h2>
        {spec.list && spec.list.length > 0 && (
          <ul className={styles.list}>
            {spec.list.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        )}
        {spec.note && <div className={styles.note}>{spec.note}</div>}
        <div className={styles.acts} data-g="btns">
          <Btn disabled={busy} onClick={dismiss}>
            {spec.cancelLabel ?? t('common:actions.cancel')}
          </Btn>
          <Btn variant={spec.danger ? 'danger' : 'primary'} loading={busy} onClick={() => void run()}>
            {busy ? t('overlays.busy') : spec.confirmLabel}
          </Btn>
        </div>
      </div>
    </div>
  );
}
