import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { settled } from '../../../shell/toast';
import { Btn, Field } from '../../../ui';
import { failure, saveModels } from '../api';
import { cleanSecret, pasteCleaned } from '../cleanInput';
import { useSettings } from '../ctx';
import { SVC } from '../fields';
import { Masked } from '../kit';
import type { ToastSpec } from '../model';
import { labelOf } from '../registry';
import type { ModelProvider, WireModelSettings } from '../wire';
import { keySaved } from './useModelTest';

/** This provider's key was saved for another address, so agentd sends it nowhere. */
const keyElsewhere = (models: WireModelSettings | null, provider: ModelProvider) =>
  models?.key_elsewhere?.includes(provider) === true && !models.backends[provider]?.has_key;

const OFFICIAL_HOST: Partial<Record<ModelProvider, string>> = {
  anthropic: 'api.anthropic.com',
  openai: 'api.openai.com',
};

/** The host the provider's key was saved for, null for its own or one without a custom address. */
export function providerRelay(models: WireModelSettings | null, provider: ModelProvider): string | null {
  const own = OFFICIAL_HOST[provider];
  if (!own) return null;
  const url = models?.backends[provider]?.base_url;
  const host = url ? URL.parse(url)?.host : null;
  return host && host !== own ? host : null;
}

export const keyNote = (models: WireModelSettings | null, provider: ModelProvider) =>
  models?.backends[provider]?.user_key ? i18next.t('settingsGroups:apiKey.fromPi') : models?.backends[provider]?.has_key ? i18next.t('settingsGroups:apiKey.stored') : keyElsewhere(models, provider) ? i18next.t('settings:model.keyElsewhere') : i18next.t('settingsGroups:apiKey.notSaved');

/** `address`: a new API address typed beside the key, saved with it. */
export function ApiKeyControl({ provider, label = 'API Key', disabled, pending, address, onSaved }: { provider: ModelProvider; label?: string; disabled?: boolean; pending?: boolean; address?: string; onSaved?: (r: WireModelSettings, removed: boolean) => void }) {
  const { t } = useTranslation(['settingsGroups', 'settings', 'common']);
  const { ro, agentdOff, models, reload } = useSettings();
  const saved = models?.backends[provider]?.has_key === true && !models.backends[provider].user_key;
  const catalogProvider = models?.backends.pi_catalog?.pi_provider ?? '';
  const slot = provider === 'pi_catalog' ? { provider, pi_provider: catalogProvider } : { provider };
  // The key goes to the saved address, so it waits while the card's own is being typed.
  const offReason = pending ? t('shared.pendingSave') : agentdOff ? t('shared.agentdOff') : t('shared.cantOperate');
  return (
    <KeyEditor label={label} name={(provider === 'pi_catalog' && catalogProvider) || (SVC.find((o) => o.value === provider)?.label ?? provider)}
      saved={saved} elsewhere={keyElsewhere(models, provider)} locked={ro || pending === true} disabled={disabled} offReason={offReason} removeNote={t('apiKey.removeNote')} beside={address === undefined ? undefined : labelOf('apiBase')}
      update={async (key) => {
        const r = await saveModels({ ...slot, ...(address !== undefined && key !== '' && { base_url: address }), ...(key === '' ? { clear_key: true } : key !== null && { api_key: key }) });
        keySaved();
        onSaved?.(r, key === '');
        reload('models');
        return keyElsewhere(r, provider) && !keyElsewhere(models, provider) ? { message: t('settings:model.keyElsewhere'), severity: 'warning' } : undefined;
      }} />
  );
}

/** The field of a saved secret, never read back: 移除 asks first. `kind`: what its texts call it.
 *  `beside`: the name of another field typed and not saved, which 保存 takes with the key or alone (`update(null)`). `update('')` removes;
 *  it resolves a notice in place of the usual one. `elsewhere`: one is kept for another address, and goes nowhere. `onType`: what the field holds, for a test before 保存. */
export function KeyEditor({ kind = 'apiKey', label, name, saved, locked, disabled, offReason, removeNote, beside, elsewhere = false, update, onEdit, onType }: {
  kind?: 'apiKey' | 'token';
  label: string;
  name: string;
  saved: boolean;
  locked: boolean;
  disabled?: boolean;
  offReason: string;
  removeNote: string;
  beside?: string;
  elsewhere?: boolean;
  onEdit?: (editing: boolean) => void;
  onType?: (typed: string) => void;
  update(value: string | null): Promise<ToastSpec | void>;
}) {
  const { t } = useTranslation(['settingsGroups', 'settings', 'common']);
  const { model } = useSettings();
  const [key, setTyped] = useState('');
  const setKey = (typed: string) => { setTyped(typed); onType?.(typed); };
  const [replacing, setReplacing] = useState(false);
  const [saving, setSaving] = useState(false);
  const fail = (message: (error: string) => string) => (e: unknown) => model.notify({ message: message(failure(e).text), severity: 'danger', about: [name] });

  const save = () => {
    const typed = cleanSecret(key);
    setSaving(true);
    void update(typed || null).then((said) => {
      setKey('');
      setReplacing(false);
      onEdit?.(false);
      settled([name]);
      model.notify(said ?? { message: typed || !beside ? t(`${kind}.saved`) : t('settings:model.changed', { label: beside }), severity: 'success' });
    }, fail((error) => (beside ? t('settings:model.notSaved', { what: beside, reason: error }) : t(`${kind}.saveFailed`, { error })))).finally(() => setSaving(false));
  };
  const remove = () =>
    model.ask({
      title: t(`${kind}.removeTitle`, { name }),
      danger: true,
      alarm: t(`${kind}.removeWarning`),
      note: saved ? removeNote : undefined,
      confirmLabel: t('common:actions.remove'),
      onConfirm: () =>
        update('').then(() => {
          settled([name]);
          model.notify({ message: t(`${kind}.removed`) });
        }, fail((error) => t(`${kind}.removeFailed`, { error }))),
    });

  const removal = (
    <Btn size="sm" variant="danger" tail="del" disabled={locked} disabledReason={offReason} onClick={remove}>
      {t('common:actions.remove')}
    </Btn>
  );
  return saved && !replacing && !beside ? (
    <>
      <Masked>{t('common:status.saved')}</Masked>
      <Btn size="sm" disabled={locked} disabledReason={offReason} onClick={() => { setReplacing(true); onEdit?.(true); }}>
        {t('apiKey.replace')}
      </Btn>
      {removal}
    </>
  ) : (
    <>
      <Field
        type="password"
        label={label}
        placeholder={t(saved ? `${kind}.placeholderReplace` : `${kind}.placeholderPaste`)}
        value={key}
        disabled={locked || disabled || saving}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        onPaste={(e) => pasteCleaned(e, key, cleanSecret, setKey)}
        onChange={setKey}
      />
      <Btn size="sm" loading={saving} disabled={locked || (!cleanSecret(key) && !beside) || saving} disabledReason={locked ? offReason : undefined} onClick={save}>
        {t('common:actions.save')}
      </Btn>
      {elsewhere && removal}
      {replacing && <Btn size="sm" disabled={saving} onClick={() => { setReplacing(false); setKey(''); onEdit?.(false); }}>{t('common:actions.cancel')}</Btn>}
    </>
  );
}
