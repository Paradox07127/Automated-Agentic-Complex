import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { Btn, Field } from '../../../ui';
import { failure, saveModels } from '../api';
import { useSettings } from '../ctx';
import { SVC } from '../fields';
import { Masked } from '../kit';
import type { ModelProvider } from '../wire';

/** Whether a provider's key is saved, as the key row's description says it. */
export const keyNote = (saved: boolean) => (saved ? i18next.t('settingsGroups:apiKey.stored') : i18next.t('settingsGroups:apiKey.notSaved'));

/**
 * One provider's API key: 已保存 with 替换 and 移除, or a field with 保存. The key goes straight to agentd's model settings for the
 * slot this row shows (for Pi's catalog, the saved catalog provider), never switches the provider in use, and is never read back.
 */
export function ApiKeyControl({ provider, label = 'API Key', disabled, pending }: { provider: ModelProvider; label?: string; disabled?: boolean; pending?: boolean }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro, agentdOff, models, reload } = useSettings();
  const [key, setKey] = useState('');
  const [replacing, setReplacing] = useState(false);
  const saved = models?.backends[provider]?.has_key === true;
  const catalogProvider = models?.backends.pi_catalog?.pi_provider ?? '';
  const slot = provider === 'pi_catalog' ? { provider, pi_provider: catalogProvider } : { provider };
  // The row shows the saved slot and address: a drafted catalog provider or address (`pending`: the card's own) waits for 应用.
  const drafted = pending === true || (provider === 'pi_catalog' && 'piProvider' in model.draft) || (provider === String(model.value('svc') ?? models?.provider) && 'apiBase' in model.draft);
  const offReason = drafted ? t('shared.pendingApply') : agentdOff ? t('shared.agentdOff') : t('shared.cantOperate');
  const fail = (message: (error: string) => string) => (e: unknown) => model.notify({ message: message(failure(e).text), severity: 'danger', persistent: true });

  const save = () => {
    if (key.trim().length < 8) return model.notify({ message: t('apiKey.tooShort'), severity: 'warning' });
    void saveModels({ ...slot, api_key: key.trim() }).then(() => {
      setKey('');
      setReplacing(false);
      reload('models');
      model.notify({ message: t('apiKey.saved'), severity: 'success' });
    }, fail((error) => t('apiKey.saveFailed', { error })));
  };
  const remove = () =>
    model.ask({
      title: t('apiKey.removeTitle', { name: (provider === 'pi_catalog' && catalogProvider) || (SVC.find((o) => o.value === provider)?.label ?? provider) }),
      danger: true,
      warning: t('apiKey.removeWarning'),
      note: t('apiKey.removeNote'),
      confirmLabel: t('common:actions.remove'),
      onConfirm: () =>
        saveModels({ ...slot, clear_key: true }).then(() => {
          reload('models');
          model.notify({ message: t('apiKey.removed') });
        }, fail((error) => t('apiKey.removeFailed', { error }))),
    });

  return saved && !replacing ? (
    <>
      <Masked>{t('common:status.saved')}</Masked>
      <Btn disabled={ro || drafted} disabledReason={offReason} onClick={() => setReplacing(true)}>
        {t('apiKey.replace')}
      </Btn>
      <Btn variant="danger" tail="del" disabled={ro || drafted} disabledReason={offReason} onClick={remove}>
        {t('common:actions.remove')}
      </Btn>
    </>
  ) : (
    <>
      <Field type="password" label={label} placeholder={saved ? t('apiKey.placeholderReplace') : t('apiKey.placeholderPaste')} value={key} disabled={ro || disabled || drafted} onChange={setKey} />
      <Btn disabled={ro || !key || drafted} disabledReason={drafted ? t('shared.pendingApply') : undefined} onClick={save}>
        {t('common:actions.save')}
      </Btn>
    </>
  );
}
