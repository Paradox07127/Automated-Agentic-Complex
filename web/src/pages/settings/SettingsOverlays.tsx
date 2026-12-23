import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Confirm, type ConfirmSpec } from '../../shell/feedback';
import { toast as pushToast } from '../../shell/toast';
import { failure } from './api';
import type { SettingsModel } from './model';

/** The model's confirms; `model.notify` toasts go to the shell's queue. */
export function SettingsOverlays({ model }: { model: SettingsModel }) {
  const { confirm, toast, notify } = model;

  useEffect(() => {
    if (!toast) return;
    const { message, ...opts } = toast;
    pushToast(message, opts);
    notify(null);
  }, [toast, notify]);

  // Closes only the confirm it was opened for.
  return confirm && <Asked key={confirm.title} spec={confirm} notify={notify} onClose={() => model.ask((c) => (c?.title === confirm.title ? null : c))} />;
}

/** While the confirmed action runs the confirm cannot be dismissed. */
function Asked({ spec, notify, onClose }: { spec: ConfirmSpec; notify: SettingsModel['notify']; onClose: () => void }) {
  const { t } = useTranslation('settings');
  const [busy, setBusy] = useState(false);
  const cancel = () => {
    if (busy) return;
    spec.onCancel?.();
    onClose();
  };
  const run = async () => {
    setBusy(true);
    try {
      await spec.onConfirm();
    } catch (e) {
      notify({ message: t('overlays.failed', { action: spec.confirmLabel, reason: failure(e).reason }), severity: 'danger' });
    }
    onClose();
  };
  return <Confirm {...spec} busy={busy} onCancel={cancel} onConfirm={() => void run()} />;
}
