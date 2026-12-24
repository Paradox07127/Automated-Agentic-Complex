import { useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { PendingItem, Question } from '../../domain';
import { dangerRuleText, useApprove } from '../../features/approval';
import type { Go } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { resolveWorkRoute } from '../../shell/resolveWorkRoute';
import { Btn } from '../../ui';
import { KIND_LABEL, requestKey } from '../../features/approval';
import styles from './Disc.module.css';

type Approval = PendingItem & { kind: 'approval' };

interface DiscProps {
  title: string;
  her: string | null;
  /** What waits on the user now, most urgent first; null when the first read failed. */
  urgent: readonly PendingItem[] | null;
  /** Each settles once agentd has answered, so the item's buttons stay off until then. */
  act: {
    onApprove: (item: Approval, decision: 'allow' | 'deny' | 'allow_session') => Promise<void>;
    onAnswer: (item: Question, verdict: 'allow' | 'deny') => Promise<void>;
    onReply: (item: Question, answers: Record<string, string[]>) => Promise<void>;
  };
  go: Go;
  /** Null while agentd is away: it is read again by itself. */
  onRetry: (() => void) | null;
}

/** Options one click can answer; a question with more, or several questions, is answered on 每日简报. */
const QUICK = 3;

/** The first waiting item, decided here: an approval by 详情 │ 拒绝 │ 批准 as on every approval surface (a dangerous one
 *  only on a second press), a one-question choice by its options. Work for a coding engine is approved on its full card, which asks what it may do. */
function Focus({ item, act, go }: { item: PendingItem; act: DiscProps['act']; go: Go }) {
  const { t } = useTranslation(['home', 'common']);
  const plugins = usePlugins();
  const dispatch = item.kind === 'approval' && item.approval_kind === 'dispatch';
  const open = () => go(dispatch ? { page: 'tasks', sel: item.id } : resolveWorkRoute(plugins, { kind: 'item', id: item.id }));
  const dangerous = !!item.dangerous;
  const danger = dangerous ? dangerRuleText(item.danger_rule ?? '') : null;
  const one = item.kind === 'question' && item.interaction_kind === 'question' && item.questions.length === 1 ? item.questions[0] : undefined;
  const [busy, setBusy] = useState(false);
  const send = (decide: () => Promise<void>) => {
    setBusy(true);
    void decide().finally(() => setBusy(false));
  };
  const decide = (allow: boolean) => {
    if (item.kind === 'approval') send(() => act.onApprove(item, allow ? 'allow' : 'deny'));
    else if (item.kind === 'question') send(() => act.onAnswer(item, allow ? 'allow' : 'deny'));
  };
  const approve = useApprove(dangerous, () => decide(true));
  const approval = item.kind === 'approval' || (item.kind === 'question' && item.interaction_kind === 'approval');
  // Esc denies from any of its buttons, as on DecisionBar.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    approve.onKeyDown(e);
    if (e.key !== 'Escape' || e.nativeEvent.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    if (!busy) decide(false);
  };
  return (
    <div className={styles.focus} role="group" aria-label={t('disc.itemLabel', { kind: KIND_LABEL[item.kind], title: item.title })}>
      <div className={styles.focusT}>
        <b>{item.title}</b>
        <span>{item.source}</span>
        {danger && <em>{t('disc.dangerHit', { rule: danger })}</em>}
      </div>
      <div className={styles.focusActs} onKeyDown={approval ? onKeyDown : undefined}>
        {approval ? (
          <>
            <Btn size="sm" variant={dispatch ? 'primary' : 'secondary'} onClick={open}>{t('common:actions.details')}</Btn>
            <Btn size="sm" variant="secondary" loading={busy} onClick={() => decide(false)}>{t('common:actions.deny')}</Btn>
            {!dispatch && (
              <Btn size="sm" variant={dangerous ? 'danger' : 'primary'} loading={busy} onClick={approve.press}>
                {approve.name}
                {approve.tail}
              </Btn>
            )}
          </>
        ) : item.kind === 'question' && one && !item.stuck && one.options.length > 0 && one.options.length <= QUICK ? (
          one.options.map((o) => (
            <Btn key={o.label} size="sm" variant="secondary" loading={busy} onClick={() => send(() => act.onReply(item, { [one.id]: [o.label] }))}>{o.label}</Btn>
          ))
        ) : (
          <Btn size="sm" variant="secondary" onClick={open}>{t('disc.goAnswer')}</Btn>
        )}
      </div>
    </div>
  );
}

export function Disc({ title, her, urgent, act, go, onRetry }: DiscProps) {
  const { t } = useTranslation(['home', 'common']);
  const plugins = usePlugins();
  const first = urgent?.[0];
  return (
    <section className={styles.disc} aria-label={title} data-g="map">
      {her && (
        <span className={styles.nowS} title={her}>
          {her}
        </span>
      )}
      {first && <Focus key={requestKey(first)} item={first} act={act} go={go} />}
      {urgent === null ? (
        <>
          <p className={styles.calm}>{t(onRetry ? 'status.conn.failed' : 'status.conn.lost')}</p>
          {onRetry && (
            <Btn size="sm" variant="secondary" onClick={onRetry}>
              {t('common:actions.retry')}
            </Btn>
          )}
        </>
      ) : (
        urgent.length > 0 && (
          <Btn variant="secondary" size="sm" icon="hand" onClick={() => go(resolveWorkRoute(plugins, { kind: 'pending' }))}>
            {t('disc.pendingCount', { count: urgent.length })}
          </Btn>
        )
      )}
    </section>
  );
}
