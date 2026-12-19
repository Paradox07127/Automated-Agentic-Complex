import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { cancelVoiceBase, importVoiceBase, retryVoiceBase } from '../../../bridge/agentd';
import { formatElapsed } from '../../../domain';
import { Btn } from '../../../ui';
import { LoadBar } from '../../../ui/game/LoadBar';
import type { Act } from '../../../domain/stack';
import { CardFrame } from '../CardFrame';
import { HudCard } from '../HudCard';
import type { DesktopStackCard } from '../model';
import body from './NoticeBody.module.css';
import styles from './DesktopNotice.module.css';

/** 语音提示卡（P3，stk）：按住说话的录音、结果（2.5 秒后自己走）和模型下载；语音识别和语音合成模型下载前先问你，一直留着等你下载或以后再说；
 *  麦克风被拒、模型下载失败时一直留着，等你关掉、去设置或重试。识别模型的下载由外壳去做，合成模型的由后台。 */
export interface VoiceHintStackCardProps {
  card: Extract<DesktopStackCard, { variant: 'voice' }>;
  act: Act;
}

export function VoiceHintStackCard({ card, act }: VoiceHintStackCardProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const [retry, setRetry] = useState<{ state: 'idle' | 'busy' } | { state: 'failed'; what: 'download' | 'retry' | 'import' | 'cancel'; text: string }>({ state: 'idle' });
  const denied = card.phase === 'mic_denied';
  const failed = card.phase === 'download_failed';
  const ask = card.phase === 'download_ask';
  // The base model's download is agentd's; the recognition model's (`voice-hint`) the shell's.
  const base = card.id === 'voice-base';
  const fraction = Math.max(0, Math.min(1, card.fraction ?? 0));
  const meta =
    card.phase === 'listening' && card.elapsed_s != null
      ? formatElapsed(card.elapsed_s * 1000)
      : card.phase === 'downloading' && card.total_mb
        ? `${Math.round(card.received_mb ?? 0)} / ${Math.round(card.total_mb)} MB`
        : undefined;
  const onRetry = () => {
    if (!base) return act({ type: 'download', id: card.id });
    setRetry({ state: 'busy' });
    retryVoiceBase().then(
      () => setRetry({ state: 'idle' }),
      (e: unknown) => setRetry({ state: 'failed', what: ask ? 'download' : 'retry', text: e instanceof Error ? e.message : String(e) }),
    );
  };
  const onImport = async () => {
    const folder = await getBridge().files.pickFolder({ purpose: 'voice_base' });
    if (!folder) return;
    setRetry({ state: 'busy' });
    importVoiceBase(folder).then(
      () => setRetry({ state: 'idle' }),
      (e: unknown) => setRetry({ state: 'failed', what: 'import', text: e instanceof Error ? e.message : String(e) }),
    );
  };
  const onCancel = () => {
    setRetry({ state: 'busy' });
    cancelVoiceBase().then(
      () => setRetry({ state: 'idle' }),
      (e: unknown) => setRetry({ state: 'failed', what: 'cancel', text: e instanceof Error ? e.message : String(e) }),
    );
  };
  const importBtn = base && (
    <Btn variant="secondary" size="sm" disabled={retry.state === 'busy'} onClick={() => void onImport()}>
      {t('stack.voice.importFolder')}
    </Btn>
  );
  return (
    <CardFrame cardId={card.id}>
      <HudCard
        title={card.title}
        state={denied || failed ? 'failed' : card.phase === 'discarded' ? 'warning' : card.phase === 'sent' || card.phase === 'downloaded' ? 'done' : 'running'}
        label={t('stack.voice.label', { title: card.title })}
        eyebrow="Voice"
        priority={3}
        meta={meta && <span className={styles.meta}>{meta}</span>}
        onClose={denied || failed ? () => act({ type: 'archive', id: card.id }) : undefined}
        footer={
          denied ? (
            <Btn variant="secondary" size="sm" onClick={() => act({ type: 'open', to: { page: 'settings', group: 'privacy', item: 'perms' }, message: t('stack.voice.openedPerms') })}>
              {t('stack.voice.goPerms')}
            </Btn>
          ) : ask && card.engine === 'breeze' ? (
            <>
              <Btn variant="primary" size="sm" onClick={() => act({ type: 'open', to: { page: 'features', item: 'tts' }, message: t('stack.voice.openedVoice') })}>
                {t('stack.voice.goVoice')}
              </Btn>
              <Btn variant="secondary" size="sm" onClick={() => act({ type: 'archive', id: card.id })}>
                {t('stack.voice.later')}
              </Btn>
            </>
          ) : ask ? (
            <>
              <Btn variant="primary" size="sm" loading={retry.state === 'busy'} onClick={onRetry}>
                {t('stack.voice.download')}
              </Btn>
              {importBtn}
              <Btn variant="secondary" size="sm" onClick={() => act({ type: 'archive', id: card.id })}>
                {t('stack.voice.later')}
              </Btn>
            </>
          ) : base && card.phase === 'downloading' ? (
            <Btn variant="secondary" size="sm" loading={retry.state === 'busy'} onClick={onCancel}>
              {t('common:actions.cancel')}
            </Btn>
          ) : (
            failed && (
              <>
                <Btn variant="secondary" size="sm" icon="refresh" loading={retry.state === 'busy'} onClick={onRetry}>
                  {t('common:actions.retry')}
                </Btn>
                {importBtn}
              </>
            )
          )
        }
      >
        {card.phase === 'downloading' ? (
          <>
            <p className={body.line}>{card.text ?? t('stack.voice.downloadingHint')} │ {Math.round(fraction * 100)}%</p>
            <LoadBar fraction={fraction} variant="port" label={t('stack.voice.progress')} tone="dark" />
          </>
        ) : (
          <p className={body.t}>{card.text || t('stack.voice.recording')}</p>
        )}
        {retry.state === 'failed' && <p className={styles.err}>{t(`stack.voice.failed.${retry.what}`, { reason: retry.text })}</p>}
      </HudCard>
    </CardFrame>
  );
}
