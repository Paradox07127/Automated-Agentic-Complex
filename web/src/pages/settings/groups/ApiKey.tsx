import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { settled } from '../../../shell/toast';
import { Btn, Field } from '../../../ui';
import { failure, saveModels } from '../api';
import { useSettings } from '../ctx';
import { SVC } from '../fields';
import { Masked } from '../kit';
import type { ToastSpec } from '../model';
import { labelOf } from '../registry';
import type { ModelProvider, WireModelSettings } from '../wire';
import { keySaved } from './useModelTest';

/** agentd dropped this provider's key with its old address, and none is saved since. */
export const keyCleared = (models: WireModelSettings | null, provider: ModelProvider) =>
  models?.key_cleared?.includes(provider) === true && !models.backends[provider]?.has_key;

export const keyNote = (models: WireModelSettings | null, provider: ModelProvider) =>
  models?.backends[provider]?.user_key ? i18next.t('settingsGroups:apiKey.fromPi') : models?.backends[provider]?.has_key ? i18next.t('settingsGroups:apiKey.stored') : keyCleared(models, provider) ? i18next.t('settings:model.keyCleared') : i18next.t('settingsGroups:apiKey.notSaved');

/** `address`: a new API address typed beside the key, saved with it. */
export function ApiKeyControl({ provider, label = 'API Key', disabled, pending, address, onSaved }: { provider: ModelProvider; label?: string; disabled?: boolean; pending?: boolean; address?: string; onSaved?: (r: WireModelSettings) => void }) {
  const { t } = useTranslation(['settingsGroups', 'settings', 'common']);
  const { ro, agentdOff, models, reload } = useSettings();
  const saved = models?.backends[provider]?.has_key === true && !models.backends[provider].user_key;
  const catalogProvider = models?.backends.pi_catalog?.pi_provider ?? '';
  const slot = provider === 'pi_catalog' ? { provider, pi_provider: catalogProvider } : { provider };
  // The key goes to the saved address, so it waits while the card's own is being typed.
  const offReason = pending ? t('shared.pendingSave') : agentdOff ? t('shared.agentdOff') : t('shared.cantOperate');
  return (
    <KeyEditor label={label} name={(provider === 'pi_catalog' && catalogProvider) || (SVC.find((o) => o.value === provider)?.label ?? provider)}
      saved={saved} locked={ro || pending === true} disabled={disabled} offReason={offReason} removeNote={t('apiKey.removeNote')} beside={address === undefined ? undefined : labelOf('apiBase')}
      update={async (body) => {
        const r = await saveModels({ ...slot, ...(address !== undefined && { base_url: address }), ...body });
        keySaved();
        onSaved?.(r);
        reload('models');
        return keyCleared(r, provider) && !keyCleared(models, provider) ? { message: t('settings:model.keyCleared'), severity: 'warning' } : undefined;
      }} />
  );
}

/** `beside`: the name of another field typed and not saved, which 保存 takes with the key or alone. `update` resolves a notice in place of the usual one. */
export function KeyEditor({ label, name, saved, locked, disabled, offReason, removeNote, beside, update, onEdit }: {
  label: string;
  name: string;
  saved: boolean;
  locked: boolean;
  disabled?: boolean;
  offReason: string;
  removeNote: string;
  beside?: string;
  onEdit?: (editing: boolean) => void;
  update(body: { api_key?: string } | { clear_key: true }): Promise<ToastSpec | void>;
}) {
  const { t } = useTranslation(['settingsGroups', 'settings', 'common']);
  const { model } = useSettings();
  const [key, setKey] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [saving, setSaving] = useState(false);
  const fail = (message: (error: string) => string) => (e: unknown) => model.notify({ message: message(failure(e).text), severity: 'danger', about: [name] });

  const save = () => {
    const typed = key.trim();
    if (typed ? typed.length < 8 : !beside) return model.notify({ message: t('apiKey.tooShort'), severity: 'warning' });
    setSaving(true);
    void update(typed ? { api_key: typed } : {}).then((said) => {
      setKey('');
      setReplacing(false);
      onEdit?.(false);
      settled([name]);
      model.notify(said ?? { message: typed || !beside ? t('apiKey.saved') : t('settings:model.changed', { label: beside }), severity: 'success' });
    }, fail((error) => (beside ? t('settings:model.notSaved', { what: beside, reason: error }) : t('apiKey.saveFailed', { error })))).finally(() => setSaving(false));
  };
  const remove = () =>
    model.ask({
      title: t('apiKey.removeTitle', { name }),
      danger: true,
      warning: t('apiKey.removeWarning'),
      note: removeNote,
      confirmLabel: t('common:actions.remove'),
      onConfirm: () =>
        update({ clear_key: true }).then(() => {
          settled([name]);
          model.notify({ message: t('apiKey.removed') });
        }, fail((error) => t('apiKey.removeFailed', { error }))),
    });

  return saved && !replacing && !beside ? (
    <>
      <Masked>{t('common:status.saved')}</Masked>
      <Btn disabled={locked} disabledReason={offReason} onClick={() => { setReplacing(true); onEdit?.(true); }}>
        {t('apiKey.replace')}
      </Btn>
      <Btn variant="danger" tail="del" disabled={locked} disabledReason={offReason} onClick={remove}>
        {t('common:actions.remove')}
      </Btn>
    </>
  ) : (
    <>
      <Field type="password" label={label} placeholder={saved ? t('apiKey.placeholderReplace') : t('apiKey.placeholderPaste')} value={key} disabled={locked || disabled || saving} onChange={setKey} />
      <Btn loading={saving} disabled={locked || (!key.trim() && !beside) || saving} disabledReason={locked ? offReason : undefined} onClick={save}>
        {t('common:actions.save')}
      </Btn>
      {replacing && <Btn disabled={saving} onClick={() => { setReplacing(false); setKey(''); onEdit?.(false); }}>{t('common:actions.cancel')}</Btn>}
    </>
  );
}
