import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { getBridge } from '../../../bridge';
import { cancelVoiceBase, importVoiceBase, retryVoiceBase } from '../../../bridge/agentd';
import type { DesktopStackCard } from '../../../bridge/protocol';
import type { Act } from '../../../domain/cardAction';
import { Btn } from '../../../ui';
import { LoadBar } from '../../../ui/game/LoadBar';
import bubble from './Bubble.module.css';
import styles from './VoiceHint.module.css';

/** Under a voice strip's words: the download's progress, its keys, and why a key did not work. */
export function VoiceHint({ card, act }: { card: Extract<DesktopStackCard, { variant: 'voice' }>; act: Act }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const [state, setState] = useState<'idle' | 'busy' | { what: 'download' | 'retry' | 'import' | 'cancel'; text: string }>('idle');
  const busy = state === 'busy';
  const ask = card.phase === 'download_ask';
  // The base model's download is agentd's; the recognition model's (`voice-hint`) the shell's.
  const base = card.id === 'voice-base';
  const run = (what: 'download' | 'retry' | 'import' | 'cancel', start: () => Promise<unknown>) => {
    setState('busy');
    start().then(() => setState('idle'), (e: unknown) => setState({ what, text: errorText(e) }));
  };
  const download = () => (base ? run(ask ? 'download' : 'retry', retryVoiceBase) : act({ type: 'download', id: card.id }));
  const importFolder = () =>
    getBridge().files.pickFolder({ purpose: 'voice_base' }).then(
      (folder) => {
        if (folder) run('import', () => importVoiceBase(folder));
      },
      (e: unknown) => setState({ what: 'import', text: errorText(e) }),
    );
  return (
    <>
      {card.phase === 'downloading' && <LoadBar fraction={card.fraction ?? 0} variant="port" label={t('stack.voice.progress')} tone="dark" />}
      <div className={styles.keys}>
        {ask && (card.engine === 'breeze' ? (
          <Btn variant="primary" size="sm" onClick={() => act({ type: 'open', to: { page: 'features', item: 'tts' }, message: t('stack.voice.openedVoice') })}>
            {t('stack.voice.goVoice')}
          </Btn>
        ) : (
          <Btn variant="primary" size="sm" loading={busy} onClick={download}>
            {t('stack.voice.download')}
          </Btn>
        ))}
        {card.phase === 'download_failed' && (
          <Btn variant="secondary" size="sm" icon="refresh" loading={busy} onClick={download}>
            {t('common:actions.retry')}
          </Btn>
        )}
        {base && card.engine !== 'breeze' && (ask || card.phase === 'download_failed') && (
          <Btn variant="secondary" size="sm" disabled={busy} onClick={importFolder}>
            {t('stack.voice.importFolder')}
          </Btn>
        )}
        {ask && (
          <Btn variant="secondary" size="sm" onClick={() => act({ type: 'archive', id: card.id })}>
            {t('stack.voice.later')}
          </Btn>
        )}
        {base && card.phase === 'downloading' && (
          <Btn variant="secondary" size="sm" loading={busy} onClick={() => run('cancel', cancelVoiceBase)}>
            {t('common:actions.cancel')}
          </Btn>
        )}
      </div>
      {typeof state === 'object' && <p className={bubble.err}>{t(`stack.voice.failed.${state.what}`, { reason: state.text })}</p>}
    </>
  );
}
