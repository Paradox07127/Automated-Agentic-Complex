import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, Field } from '../../../ui';
import { useServiceRecords } from '../api';
import { cleanApiUrl, pasteCleaned } from '../cleanInput';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { keyOptions, onLocalNetwork } from '../fields';
import { labelOf } from '../registry';
import { useSaveService } from '../servicesDraft';
import { SetRow } from '../SetRow';
import { ApiKeyControl, keyNote } from './ApiKey';
import engine from './Engine.module.css';

/** 兼容 API: the address of a model the user runs, config.json's model service, which the shell saves and restarts the backend with,
 *  and its key. The settings and the first-run guide both show these rows; the callbacks run after a save. */
export function OwnModelRows({ onKey, onAddress }: { onKey?: () => void; onAddress?: () => void }) {
  const { t } = useTranslation(['settings', 'common', 'onboarding', 'settingsGroups']);
  const { model, models, ro } = useSettings();
  const c = useControls();
  const saveService = useSaveService();
  const llm = useServiceRecords().data?.llm;
  const [typed, setTyped] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const url = llm?.mode === 'url' ? llm.url : '';
  const shown = typed ?? url;
  const off = ro || !llm || saving;
  const noKey = model.value('acct') === 'local_no_auth';
  // Pi set back to its own account takes a server on the local network without a key as well.
  const keyless = noKey || (model.value('acct') === 'existing_login' && onLocalNetwork(url) && !models?.backends.compatible?.has_key);
  /** An empty address turns it off, with the command that starts it. */
  const save = async () => {
    const to = cleanApiUrl(shown, 'compatible');
    const remote = (address: string) => address !== '' && !onLocalNetwork(address);
    // A server on the local network is first tried without a key, unless the last one there had one; one elsewhere with a key.
    const keyed = !remote(url) && models?.backends.compatible?.has_key;
    const acct = remote(to) ? noKey && !remote(url) && 'api_key' : to !== '' && !keyed && !noKey && 'local_no_auth';
    const was = model.value('acct') ?? null;
    setSaving(true);
    try {
      // Before the address, whose save restarts agentd.
      if (acct && !(await model.save({ acct }, labelOf('apikey')))) return;
      if (!(await saveService('llm', { mode: to ? 'url' : 'off', url: to, command: '', cwd: '' })).ok) {
        if (acct) await model.save({ acct: was }, labelOf('apikey'));
        return;
      }
      setTyped(null);
      model.notify({ message: t('model.changed', { label: labelOf('svc_llm') }), severity: 'success' });
      onAddress?.();
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      <SetRow
        id="svc_llm"
        title={labelOf('svc_llm')}
        desc={llm?.mode === 'local' ? t('onboarding:chat.localCommand') : undefined}
        control={
          <>
            <span className={engine.url}>
              <Field
                label={labelOf('svc_llm')}
                placeholder="http://127.0.0.1:11434/v1"
                value={shown}
                disabled={off}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                onPaste={(e) => pasteCleaned(e, shown, (v) => cleanApiUrl(v, 'compatible'), setTyped)}
                onChange={setTyped}
              />
            </span>
            <Btn loading={saving} disabled={off || (!cleanApiUrl(shown, 'compatible') && llm.mode === 'off')} onClick={() => void save()}>
              {t('common:actions.save')}
            </Btn>
          </>
        }
      />
      <SetRow
        id="apikey"
        title={labelOf('apikey')}
        desc={keyless ? t('settingsGroups:model.noKeyNeeded') : keyNote(models, 'compatible')}
        descTone={keyless || models?.backends.compatible?.has_key ? undefined : 'attention'}
        control={
          <>
            {(noKey || url !== '') && c.choice('acct', keyOptions(model.value('acct')), false, 'API Key')}
            {!noKey && <ApiKeyControl provider="compatible" pending={cleanApiUrl(shown, 'compatible') !== url} onSaved={onKey} />}
          </>
        }
      />
    </>
  );
}
