import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatClock, type Question } from '../../domain';
import { DecisionBar, QuestionBox } from '../../features/approval';
import PROTOCOL from '../../features/approval/protocolWords.json';
import { CodeBlock } from '../../features/trace';
import { Btn, OptionRow, Pill, Receipt } from '../../ui';
import { Head, Who } from './TextMessage';
import styles from './Messages.module.css';
import qc from './QuestionCard.module.css';

/** Seconds a cancel can still be undone before it is sent. */
export const UNDO_S = 5;

export interface QuestionCardProps {
  at: number;
  /** The request while it still waits; null once handled. */
  question: Question | null;
  /** The request as listed, also after it was handled: its kind, job and preview. */
  request?: Question | null;
  roleName: string;
  now: number;
  /** Answer text once answered here. */
  answered: string | null;
  /** Cancelled here (after the undo window). */
  cancelled?: boolean;
  /** Every question id with 1–2 answers (option, text); the card waits on a returned promise. */
  onAnswer: (answers: Record<string, string[]>) => void | Promise<unknown>;
  /** Sent once the 5 s undo window has passed. */
  onCancel: () => void;
  /** Her head picture; without it the first character of `roleName`. */
  headUrl?: string | undefined;
  /** First of consecutive messages by this speaker. */
  first?: boolean;
}

/** Question or approval request from the role, inline in the stream beside her head: a plate with one OptionRow per answer, as on the task paper; a question also takes free text (QuestionBox). 发送 below keeps the one yellow button. */
export function QuestionCard({ at, question, request = question, roleName, now, answered, cancelled, onAnswer, onCancel, headUrl, first }: QuestionCardProps) {
  const { t } = useTranslation(['chat', 'common']);
  const [v, setV] = useState<{ selected: string | null; text: string }>({ selected: null, text: '' });
  const [undoing, setUndoing] = useState(false);
  const cancel = useRef(onCancel);
  // A cancel still in its undo window; the card going away sends it at once.
  const unsent = useRef(false);
  const hold = (on: boolean) => {
    unsent.current = on;
    setUndoing(on);
  };
  useEffect(() => {
    cancel.current = onCancel;
  });
  useEffect(
    () => () => {
      if (unsent.current) cancel.current();
    },
    [],
  );
  useEffect(() => {
    if (!undoing) return;
    const id = setTimeout(() => {
      hold(false);
      cancel.current();
    }, UNDO_S * 1000);
    return () => clearTimeout(id);
  }, [undoing]);

  const approval = request?.interaction_kind === 'approval';
  const pending = question != null && !answered && !cancelled;
  return (
    <div className={styles.msg} data-kind="question" data-first={first || undefined} data-pending={pending || undefined}>
      <Who name={roleName} at={at} />
      {first && <Head name={roleName} url={headUrl} />}
      <div className={styles.stack}>
        <div className={qc.qcard}>
          <div className={qc.qhead}>
            <span className={qc.qicon} aria-hidden="true" />
            <span className={qc.qkind}>{approval ? t('question.approval') : t('question.question')}</span>
            {request?.job_id && <Pill tone="neutral">{t('question.fromJob')}</Pill>}
            {/* While it waits, the decision bar below carries the yellow 待回答 / 待批准 block. */}
            {!pending && <Pill tone={answered ? 'success' : 'neutral'}>{answered ? t('question.answered') : cancelled ? t('common:status.canceled') : approval ? t('common:status.awaitingApproval') : t('common:status.awaitingAnswer')}</Pill>}
          </div>
          {approval && question?.preview_text && (
            <div className={qc.preview}>
              <CodeBlock code={question.preview_text} preview={6} label={t('question.content')} />
            </div>
          )}
          {!question && !answered && !cancelled && <p className={qc.qtitle}>{t('question.gone')}</p>}
          {answered ? (
            <Receipt>{t('question.answeredWith', { answer: answered })}</Receipt>
          ) : cancelled ? (
            <Receipt tone="neutral">{t('question.cancelReceipt')}</Receipt>
          ) : undoing ? (
            <div className={qc.undo}>
              <Receipt tone="neutral">{t('question.cancelReceipt')}</Receipt>
              <Btn variant="text" size="sm" onClick={() => hold(false)}>
                {t('common:actions.undo')}
              </Btn>
              <span className={styles.cap}>{t('question.undoWithin', { seconds: UNDO_S })}</span>
            </div>
          ) : question && approval ? (
            <ApprovalChoice question={question} selected={v.selected} onSelect={(selected) => setV({ selected, text: '' })} onAnswer={onAnswer} onCancel={() => hold(true)} />
          ) : question ? (
            <QuestionBox question={question} now={now} secondaryEmphasis selected={v.selected} text={v.text} onChange={setV} onAnswer={onAnswer} onCancel={() => hold(true)} />
          ) : null}
        </div>
      </div>
    </div>
  );
}

interface ApprovalChoiceProps {
  question: Question;
  selected: string | null;
  onSelect: (option: string | null) => void;
  onAnswer: (answers: Record<string, string[]>) => void;
  onCancel: () => void;
}

/** Approval answers come from the product offer; no free text. */
function ApprovalChoice({ question, selected, onSelect, onAnswer, onCancel }: ApprovalChoiceProps) {
  const { t } = useTranslation(['chat', 'common']);
  const item = question.questions[0]!;
  const id = item.id;
  const options = item.options.map((o) => o.label).filter((o) => o !== PROTOCOL.answers.allow_session);
  const allowSession = question.approval_answers?.includes('allow_session') && !question.dangerous && !question.danger_rule;
  return (
    <>
      <p className={qc.qtitle}>{item.question}</p>
      <div className={qc.aopts} role="listbox" aria-label={t('question.options')}>
        {options.map((o) => (
          <OptionRow key={o} label={o} selected={o === selected} onClick={() => onSelect(o === selected ? null : o)} />
        ))}
      </div>
      <DecisionBar
        inset
        secondaryEmphasis
        kind="approval"
        meta={question.expires_at != null ? t('question.validUntil', { time: formatClock(question.expires_at) }) : undefined}
        primary={{ label: t('question.submit'), disabled: selected == null, disabledReason: t('question.pick'), onClick: () => selected && onAnswer({ [id]: [selected] }) }}
        secondary={[{ label: t('question.cancel'), onClick: onCancel }, ...(allowSession ? [{ label: t('common:actions.allowForThisChat'), onClick: () => onAnswer({ [id]: ['allow_session'] }) }] : [])]}
      />
    </>
  );
}
