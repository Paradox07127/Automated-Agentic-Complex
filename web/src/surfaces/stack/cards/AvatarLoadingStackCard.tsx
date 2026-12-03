import { useState } from 'react';
import { getBridge } from '../../../bridge';
import { Btn } from '../../../ui';
import { ErrorNotice } from '../../../ui/ErrorNotice';
import type { Act } from '../actions';
import { CardFrame } from '../CardFrame';
import { HudCard } from '../HudCard';
import { priorityOf, type DesktopStackCard } from '../model';
import styles from './DesktopNotice.module.css';

/** 角色加载失败时展示原因与重启入口。 */
export interface AvatarLoadingStackCardProps {
  card: Extract<DesktopStackCard, { variant: 'loading' }>;
  act: Act;
}

export function AvatarLoadingStackCard({ card, act }: AvatarLoadingStackCardProps) {
  const [restart, setRestart] = useState<{ state: 'idle' | 'busy' | 'sent' } | { state: 'failed'; text: string }>({ state: 'idle' });
  const onRestart = () => {
    setRestart({ state: 'busy' });
    getBridge().supervisor.restart('avatar').then(
      () => setRestart({ state: 'sent' }),
      (e: unknown) => setRestart({ state: 'failed', text: e instanceof Error ? e.message : String(e) }),
    );
  };
  return (
    <CardFrame cardId={card.id}>
      <HudCard
        title="角色加载失败"
        state="failed"
        label={`角色：${card.title}`}
        alarm
        priority={priorityOf(card)}
        footer={
          <>
            <Btn variant="secondary" size="sm" icon="refresh" loading={restart.state === 'busy'} disabled={restart.state === 'sent'} disabledReason="已重新启动" onClick={onRestart}>
              {restart.state === 'sent' ? '正在重新启动' : '重新启动'}
            </Btn>
            <Btn variant="ghost" size="sm" onClick={() => act({ type: 'open', to: { page: 'diag', item: 'avatar', focus: 'proc-avatar' }, message: '已在主窗口打开：诊断 › 角色进程' })}>
              前往诊断
            </Btn>
            <Btn variant="ghost" size="sm" onClick={() => act({ type: 'archive', id: card.id })}>
              关闭
            </Btn>
          </>
        }
      >
        <ErrorNotice inline failure={card.code ? { code: card.code, detail: card.detail } : { code: '', detail: card.title }} component="renderer" />
        {restart.state === 'failed' && <p className={styles.err}>重启失败：{restart.text}</p>}
      </HudCard>
    </CardFrame>
  );
}
