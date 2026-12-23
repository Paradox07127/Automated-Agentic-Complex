import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { post } from '../../bridge/agentd';
import { errText } from '../../features/error/errText';
import { localized, PLUGIN_TABLE_KEY, type UserPlugin } from '../../shell/pluginTable';
import { toast } from '../../shell/toast';
import { Btn, Field, TextArea } from '../../ui';
import { GameSeg, Pop } from '../../ui/game';
import { usePluginFlip } from '../settings/flip';
import { nameOf, unmetOf } from './entries';
import styles from './board.module.css';

/** 新建, or 编辑 of one made here (`plugin`): a question and what is sent with it, saved as a plug-in of one action. */
export function PluginForm({ plugin, on, onSaved, onClose }: { plugin?: UserPlugin; on: (id: string) => boolean; onSaved: (id: string) => void; onClose: () => void }) {
  const { t } = useTranslation(['userPlugins', 'common']);
  const qc = useQueryClient();
  const flip = usePluginFlip();
  const [name, setName] = useState(localized(plugin?.name));
  const [prompt, setPrompt] = useState(plugin?.prompt ?? '');
  const [reads, setReads] = useState<string>(plugin?.actions[0]?.inputs[0] ?? 'none');
  const [busy, setBusy] = useState(false);
  const off = unmetOf(['light_ai|harness_bridge', ...(reads === 'none' ? [] : ['screen_reading'])], on);
  const save = async () => {
    setBusy(true);
    try {
      const { id } = await post<UserPlugin>('/plugins', { ...(plugin && { plugin_id: plugin.id }), name: name.trim(), prompt: prompt.trim(), reads });
      if (off.length) await flip(off[0]!, true, off.slice(1));
      await qc.invalidateQueries({ queryKey: PLUGIN_TABLE_KEY });
      onSaved(id);
    } catch (e) {
      toast(t('detail.saveFailed', { reason: errText(e) }), { severity: 'danger' });
      setBusy(false);
    }
  };
  return (
    <Pop
      open
      title={plugin ? t('form.editTitle', { name: localized(plugin.name) }) : t('form.title')}
      keepOnScrim
      width={540}
      onClose={onClose}
      actions={
        <>
          <Btn variant="secondary" minWidth={132} tail="close" disabled={busy} onClick={onClose}>
            {t('common:actions.cancel')}
          </Btn>
          <Btn variant="primary" minWidth={132} loading={busy} disabled={!name.trim() || !prompt.trim()} disabledReason={t('form.empty')} onClick={() => void save()}>
            {off.length ? t('form.saveWith', { names: off.map((id) => nameOf(id)).join(t('listSep')) }) : t('common:actions.save')}
          </Btn>
        </>
      }
    >
      <div className={styles.form}>
        <span aria-hidden="true">{t('form.name')}</span>
        <Field label={t('form.name')} autoFocus autoComplete="off" value={name} disabled={busy} onChange={setName} />
        <span aria-hidden="true">{t('form.prompt')}</span>
        <TextArea label={t('form.prompt')} rows={4} maxLength={4000} value={prompt} disabled={busy} onChange={setPrompt} />
        <span aria-hidden="true">{t('form.reads')}</span>
        <GameSeg
          label={t('form.reads')}
          width="auto"
          value={reads}
          disabled={busy}
          options={[{ value: 'none', label: t('form.none') }, { value: 'selection', label: t('outbound.wintext') }, { value: 'screenshot', label: t('form.window') }]}
          onChange={setReads}
        />
      </div>
    </Pop>
  );
}
