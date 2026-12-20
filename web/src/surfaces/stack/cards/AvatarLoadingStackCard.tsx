import { useState } from 'react';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { useDevMode } from '../../../shell/devMode';
import { Btn } from '../../../ui';
import { ErrorNotice } from '../../../features/error';
import type { Act } from '../../../domain/stack';
import { CardFrame } from '../CardFrame';
import { HudCard } from '../HudCard';
import type { DesktopStackCard } from '../model';
import styles from './DesktopNotice.module.css';

/** 角色加载失败时展示原因与重启入口；在通知条里显示，不带自己的告警外观。 */
export interface AvatarLoadingStackCardProps {
  card: Extract<DesktopStackCard, { variant: 'loading' }>;
  act: Act;
}

export function AvatarLoadingStackCard({ card, act }: AvatarLoadingStackCardProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const dev = useDevMode();
  const [restart, setRestart] = useState<{ state: 'idle' | 'busy' | 'sent' } | { state: 'failed'; text: string }>({ state: 'idle' });
  const onRestart = () => {
    setRestart({ state: 'busy' });
    getBridge().supervisor.restart('avatar').then(
      () => setRestart({ state: 'sent' }),
      (e: unknown) => setRestart({ state: 'failed', text: errorText(e) }),
    );
  };
  return (
    <CardFrame cardId={card.id}>
      <HudCard
        title={t('stack.avatar.title')}
        label={t('stack.avatar.label', { title: card.title })}
        footer={
          <>
            <Btn variant="secondary" size="sm" icon="refresh" loading={restart.state === 'busy'} disabled={restart.state === 'sent'} disabledReason={t('stack.avatar.restarted')} onClick={onRestart}>
              {restart.state === 'sent' ? t('stack.avatar.restarting') : t('stack.avatar.restart')}
            </Btn>
            {dev && (
              <Btn variant="ghost" size="sm" onClick={() => act({ type: 'open', to: { page: 'diag', item: 'avatar', focus: 'proc-avatar' }, message: t('stack.avatar.openedDiag') })}>
                {t('stack.avatar.goDiag')}
              </Btn>
            )}
            <Btn variant="ghost" size="sm" onClick={() => act({ type: 'archive', id: card.id })}>
              {t('common:actions.close')}
            </Btn>
          </>
        }
      >
        <ErrorNotice inline failure={card.code ? { code: card.code, detail: card.detail } : { code: '', detail: card.title }} component="renderer" />
        {restart.state === 'failed' && <p className={styles.err}>{t('stack.avatar.restartFailed', { reason: restart.text })}</p>}
      </HudCard>
    </CardFrame>
  );
}
