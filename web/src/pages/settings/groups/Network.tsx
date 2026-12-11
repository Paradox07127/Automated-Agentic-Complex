import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { Field } from '../../../ui';
import { useSettings } from '../ctx';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';

/** 网络: the HTTP(S) proxy agentd and the kernels it starts go out through; written on blur, applied with a backend restart. */
export function NetworkSection() {
  const { t } = useTranslation('settingsGroups');
  const { model, ro } = useSettings();
  const saved = String(model.value('proxy') ?? '');
  const [bad, setBad] = useState<string | null>(null);
  const commit = async (raw: string) => {
    const v = raw.trim();
    const check = await getBridge().settings.validateProxy(v);
    if (!check.ok) return setBad(t(`network.invalid.${check.reason}`));
    setBad(null);
    if (v !== saved) model.set('proxy', v);
  };
  return (
    <SetSection title={t('network.section')}>
      <SetRow
        id="proxy"
        title={labelOf('proxy')}
        desc={bad ?? (saved ? t('network.descOn') : t('network.descOff'))}
        descTone={bad ? 'bad' : undefined}
        info={t('network.info')}
        control={
          <Field
            key={saved}
            label={labelOf('proxy')}
            placeholder="http://127.0.0.1:7890"
            defaultValue={saved}
            invalid={bad != null}
            disabled={ro}
            spellCheck={false}
            onBlur={(e) => void commit(e.currentTarget.value)}
            onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          />
        }
      />
    </SetSection>
  );
}
