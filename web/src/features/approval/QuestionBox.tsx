import { useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { CountdownRing } from '../../charts';
import { type Question, type QuestionItem } from '../../domain';
import { Btn, OptionRow, TextArea } from '../../ui';
import { DecisionBar } from './DecisionBar';
import { useCountdown } from './useCountdown';
import { WaitMeter } from './WaitMeter';
import styles from './QuestionBox.module.css';

/** 提问卡：每道题一组选项行 + 自由文本，1–3 题；每题选项或文字任一非空才能提交；没有期限时写「不限时 · 等了 N 分钟」；主窗口里提交和取消在「等你决定」条里，桌面紧凑版是一行小按钮。 */
export interface QuestionBoxProps {
  /** 提问数据 */
  question: Question;
  /** 当前时间，算已等待时长 */
  now: number;
  /** 桌面紧凑版：放在白纸卡里，题目由外层卡片头显示 */
  compact?: boolean;
  /** 第一题已选选项 */
  selected?: string | null;
  /** 第一题自由文本 */
  text?: string;
  /** 第一题选择或输入 */
  onChange?: (next: { selected: string | null; text: string }) => void;
  /** 提交：每个题目 id 对应 1–2 条回答（选项、文字） */
  onAnswer?: (answers: Record<string, string[]>) => void;
  /** 取消请求 */
  onCancel?: () => void;
  /** 同屏已有别的黄色主按钮（如对话页的发送）：提交回答降为 secondary */
  secondaryEmphasis?: boolean;
}

type Draft = { selected: string | null; text: string };

const answerOf = (d: Draft | undefined): string[] => [d?.selected ?? '', d?.text.trim() ?? ''].filter((x) => x.length > 0);

export function QuestionBox({ question, now, compact, selected = null, text = '', onChange, onAnswer, onCancel, secondaryEmphasis }: QuestionBoxProps) {
  const { t } = useTranslation('features');
  const items: QuestionItem[] = question.questions.length > 0 ? question.questions : [{ id: '', question: question.title, options: question.options.map((label) => ({ label })) }];
  const firstId = items[0]?.id ?? '';
  const [drafts, setDrafts] = useState<Record<string, Draft>>({ [firstId]: { selected, text } });
  const [from, setFrom] = useState({ selected, text });
  if (from.selected !== selected || from.text !== text) {
    setFrom({ selected, text });
    setDrafts((d) => ({ ...d, [firstId]: { selected, text } }));
  }
  const left = useCountdown(question.seconds_left, !question.resolved);
  const canSubmit = items.every((q) => answerOf(drafts[q.id]).length > 0);

  const update = (qid: string, next: Draft) => {
    setDrafts((d) => ({ ...d, [qid]: next }));
    if (qid === firstId) onChange?.(next);
  };
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (canSubmit) onAnswer?.(Object.fromEntries(items.map((q) => [q.id, answerOf(drafts[q.id])])));
  };
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <form data-stub="QuestionBox" className={styles.root} data-compact={compact || undefined} aria-label={question.title} onSubmit={submit}>
      <div className={styles.head}>
        {!compact && <h3 className={styles.title}>{question.title}</h3>}
        <span className={styles.time}>
          {question.seconds_left == null ? <span>{t('approval.question.noLimit')}</span> : <CountdownRing secondsLeft={left} windowS={null} size="mini" onPaper={compact} />}
          <WaitMeter since={question.since} now={now} onPaper={compact} />
        </span>
      </div>
      <p className={styles.source}>{question.source}</p>
      {question.resolved ? (
        <p className={styles.done} role="status">
          {t('approval.question.answered')}
        </p>
      ) : (
        <>
          {items.map((q, i) => {
            const d = drafts[q.id] ?? { selected: null, text: '' };
            return (
              <div key={q.id} className={styles.item}>
                {i > 0 && <h4 className={styles.title}>{q.question}</h4>}
                <div className={styles.options} role="listbox" aria-label={items.length > 1 ? t('approval.question.optionsFor', { question: q.question }) : t('approval.question.options')}>
                  {q.options.map((o) => (
                    <OptionRow key={o.label} label={o.description ? `${o.label} │ ${o.description}` : o.label} size={compact ? 'desk' : 'main'} selected={o.label === d.selected} onClick={() => update(q.id, { selected: o.label === d.selected ? null : o.label, text: d.text })} />
                  ))}
                </div>
                <TextArea
                  rows={compact ? 1 : 2}
                  label={items.length > 1 ? t('approval.question.writeAnswerFor', { question: q.question }) : t('approval.question.writeAnswer')}
                  placeholder={t('approval.question.placeholder')}
                  value={d.text}
                  onChange={(text) => update(q.id, { selected: d.selected, text })}
                  onKeyDown={onKey}
                />
              </div>
            );
          })}
          {compact ? (
            // On the paper desk card the outer card already says what it waits for; keep one row of small buttons.
            <div className={styles.foot}>
              <Btn variant="primary" size="sm" disabled={!canSubmit} disabledReason={t('approval.question.needAnswer')} onClick={() => submit()}>
                {t('approval.question.submit')}
              </Btn>
              {onCancel && (
                <Btn variant="text" size="sm" onClick={onCancel}>
                  {t('approval.question.cancel')}
                </Btn>
              )}
            </div>
          ) : (
            <DecisionBar
              inset
              secondaryEmphasis={secondaryEmphasis}
              kind="question"
              primary={{ label: t('approval.question.submit'), disabled: !canSubmit, disabledReason: t('approval.question.needAnswer'), onClick: () => submit() }}
              secondary={onCancel ? [{ label: t('approval.question.cancel'), onClick: onCancel }] : []}
            />
          )}
        </>
      )}
    </form>
  );
}
