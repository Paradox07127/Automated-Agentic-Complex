import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, Field } from '../../../ui';
import { useServiceRecords } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { isLoopback, keyOptions } from '../fields';
import { labelOf } from '../registry';
import { useSaveService } from '../servicesDraft';
import { SetRow } from '../SetRow';
import { ApiKeyControl, keyNote } from './ApiKey';
import steps from './KernelSteps.module.css';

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
  const save = async () => {
    const to = shown.trim();
    // A server on this machine is taken without a key unless one is saved for it; agentd takes no other address so.
    const keyed = to === url && models?.backends.compatible?.has_key;
    const acct = isLoopback(to) ? !keyed && !noKey && 'local_no_auth' : noKey && 'api_key';
    setSaving(true);
    try {
      // Before the address, whose save restarts agentd.
      if (acct && !(await model.save({ acct }, labelOf('apikey')))) return;
      if (!(await saveService('llm', { mode: 'url', url: to, command: '', cwd: '' })).ok) return;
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
            <span className={steps.url}>
              <Field label={labelOf('svc_llm')} placeholder="http://127.0.0.1:11434/v1" value={shown} disabled={off} onChange={setTyped} />
            </span>
            <Btn loading={saving} disabled={off || !shown.trim()} onClick={() => void save()}>
              {t('common:actions.save')}
            </Btn>
          </>
        }
      />
      <SetRow
        id="apikey"
        title={labelOf('apikey')}
        desc={noKey ? t('settingsGroups:model.noKeyNeeded') : keyNote(models, 'compatible')}
        descTone={noKey || models?.backends.compatible?.has_key ? undefined : 'attention'}
        control={
          <>
            {(noKey || isLoopback(url)) && c.seg('acct', keyOptions(model.value('acct')), false, 'API Key')}
            {!noKey && <ApiKeyControl provider="compatible" pending={shown.trim() !== url} onSaved={onKey} />}
          </>
        }
      />
    </>
  );
}
