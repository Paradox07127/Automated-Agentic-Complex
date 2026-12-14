// The detail of an open approval or question no listed task holds, most often an external coding session's: who asks, then its paper.
import { useTranslation } from 'react-i18next';
import type { Approval, Question } from '../../domain';
import { Pill } from '../../ui';
import { MicroLabel } from '../../ui/game';
import { Pin } from './Glyphs';
import { askAnswer, AskPaper, isAsk, QuestionPaper, type Verdict } from './Papers';
import type { TaskDesk } from './useTaskDesk';
import styles from './Detail.module.css';

export interface ItemDetailProps {
  item: Approval | Question;
  desk: TaskDesk;
  /** 时间线 ↗ of a card asked in a turn; only in 开发者模式. */
  onOpenTurn?: ((trace: string) => void) | undefined;
  /** 会话 ↗ of an own session's card: its task. */
  onOpenTask: (id: string) => void;
}

export function ItemDetail({ item, desk, onOpenTurn, onOpenTask }: ItemDetailProps) {
  const { t } = useTranslation(['tasks', 'common']);
  const actions = desk.actions!;
  const session = item.kind === 'approval' ? (desk.view?.sessions.find((s) => s.id === item.session_id || s.id === item.display_session) ?? null) : null;
  const ext = session?.kind === 'ext';
  const own = session && !ext ? session.task_id : null;
  const where = session ? [t('detail.whereCode', { agent: session.agent }), session.cwd].filter(Boolean).join(' │ ') : item.source;
  const decide = (v: Verdict, mode?: string, reason?: string) => (item.kind === 'approval' ? actions.approve([item.id], v, mode, reason) : actions.answer(item, askAnswer(item, v)));
  return (
    <>
      <div className={styles.head}>
        <div className={styles.kind}>
          <i aria-hidden="true" />
          <MicroLabel>{`${item.kind === 'approval' ? 'Coding Session' : 'Role Task'} / ${item.id.slice(-6)}`}</MicroLabel>
        </div>
        <div className={styles.trow}>
          <h2 title={session?.title || item.title}>{session?.title || item.title}</h2>
          <Pill size="lg" tone="attention">
            <span aria-hidden="true">◆</span>
            {t(isAsk(item) ? 'common:status.awaitingApproval' : 'common:status.awaitingAnswer')}
          </Pill>
        </div>
        <div className={styles.where}>
          <Pin />
          <span title={where}>{where}</span>
        </div>
        <div className={styles.sep} />
      </div>
      <div className={styles.scroll} data-detail-scroll="">
        {isAsk(item) ? (
          <AskPaper
            key={item.id}
            item={item}
            onDecide={decide}
            onOpenSession={session && ext ? () => void actions.jumpTo(session) : own ? () => onOpenTask(own) : undefined}
            onOpenTimeline={onOpenTurn && item.kind === 'approval' && item.trace_id ? () => onOpenTurn(item.trace_id!) : undefined}
          />
        ) : (
          <QuestionPaper key={item.id} question={item} now={desk.now} onAnswer={(ans, unmounted?: boolean) => actions.answer(item, ans, unmounted)} onCancel={() => void actions.cancelQuestion(item)} />
        )}
      </div>
    </>
  );
}
