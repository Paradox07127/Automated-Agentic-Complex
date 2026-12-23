import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { Btn, Field } from '../../../ui';
import { failure, saveModels } from '../api';
import { useSettings } from '../ctx';
import { SVC } from '../fields';
import { Masked } from '../kit';
import type { ModelProvider, WireModelSettings } from '../wire';

/** agentd dropped this provider's key with its old address, and none is saved since. */
export const keyCleared = (models: WireModelSettings | null, provider: ModelProvider) =>
  models?.key_cleared === true && models.provider === provider && !models.backends[provider]?.has_key;

/** Whether a provider's key is saved, as the key row's description says it. */
export const keyNote = (models: WireModelSettings | null, provider: ModelProvider) =>
  models?.backends[provider]?.has_key ? i18next.t('settingsGroups:apiKey.stored') : keyCleared(models, provider) ? i18next.t('settings:model.keyCleared') : i18next.t('settingsGroups:apiKey.notSaved');

/**
 * One provider's API key: 已保存 with 替换 and 移除, or a field with 保存. The key goes straight to agentd's model settings for the
 * slot this row shows (for Pi's catalog, the saved catalog provider), never switches the provider in use, and is never read back.
 * `onSaved` runs after each key saved or removed: `has_key` stays true when one key replaces another.
 */
export function ApiKeyControl({ provider, label = 'API Key', disabled, pending, onSaved }: { provider: ModelProvider; label?: string; disabled?: boolean; pending?: boolean; onSaved?: () => void }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro, agentdOff, models, reload } = useSettings();
  const saved = models?.backends[provider]?.has_key === true;
  const catalogProvider = models?.backends.pi_catalog?.pi_provider ?? '';
  const slot = provider === 'pi_catalog' ? { provider, pi_provider: catalogProvider } : { provider };
  // The row shows the saved slot and address: a drafted catalog provider or address (`pending`: the card's own) waits for 应用.
  const drafted = pending === true || (provider === 'pi_catalog' && 'piProvider' in model.draft) || (provider === String(model.value('svc') ?? models?.provider) && 'apiBase' in model.draft);
  const offReason = drafted ? t('shared.pendingApply') : agentdOff ? t('shared.agentdOff') : t('shared.cantOperate');
  return (
    <KeyEditor label={label} name={(provider === 'pi_catalog' && catalogProvider) || (SVC.find((o) => o.value === provider)?.label ?? provider)}
      saved={saved} locked={ro || drafted} disabled={disabled} offReason={offReason} removeNote={t('apiKey.removeNote')}
      update={async body => { await saveModels({ ...slot, ...body }); onSaved?.(); reload('models'); }} />
  );
}

/** Only the masked field and confirmation UI are shared. Each caller owns its credential endpoint. */
export function KeyEditor({ label, name, saved, locked, disabled, offReason, removeNote, update, onEdit }: {
  label: string;
  name: string;
  saved: boolean;
  locked: boolean;
  disabled?: boolean;
  offReason: string;
  removeNote: string;
  onEdit?: (editing: boolean) => void;
  update(body: { api_key: string } | { clear_key: true }): Promise<void>;
}) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model } = useSettings();
  const [key, setKey] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [saving, setSaving] = useState(false);
  const fail = (message: (error: string) => string) => (e: unknown) => model.notify({ message: message(failure(e).text), severity: 'danger', persistent: true });

  const save = () => {
    if (key.trim().length < 8) return model.notify({ message: t('apiKey.tooShort'), severity: 'warning' });
    setSaving(true);
    void update({ api_key: key.trim() }).then(() => {
      setKey('');
      setReplacing(false);
      onEdit?.(false);
      model.notify({ message: t('apiKey.saved'), severity: 'success' });
    }, fail((error) => t('apiKey.saveFailed', { error }))).finally(() => setSaving(false));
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
          model.notify({ message: t('apiKey.removed') });
        }, fail((error) => t('apiKey.removeFailed', { error }))),
    });

  return saved && !replacing ? (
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
      <Btn loading={saving} disabled={locked || !key.trim() || saving} disabledReason={locked ? offReason : undefined} onClick={save}>
        {t('common:actions.save')}
      </Btn>
      {replacing && <Btn disabled={saving} onClick={() => { setReplacing(false); setKey(''); onEdit?.(false); }}>{t('common:actions.cancel')}</Btn>}
    </>
  );
}
