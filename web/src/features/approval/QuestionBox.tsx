import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { type Question } from '../../domain';
import { Btn, OptionRow, Receipt, TextArea, useCountdown } from '../../ui';
import { TimeLeft } from './ApprovalCard';
import { WaitMeter } from './WaitMeter';
import styles from './QuestionBox.module.css';

/** Seconds an answer can still be undone before it is sent. */
const UNDO_S = 5;

type Answers = Record<string, string[]>;

/** 提问卡：每道题一组选项行 + 自由文本，1–3 题；有期限时写「剩余 N 秒」。一道题的卡点选项就回答，文字用回车提交，多道题选完点「提交回答」；答案先留 5 秒可撤销再发出。紧凑版是一行小按钮。 */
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
  /** 提交：每个题目 id 对应 1–2 条回答（选项、文字）；`unmounted` 为真时卡片已不在屏上，只该把答案送出。返回 Promise 时卡片等它结束，期间不再收回答 */
  onAnswer?: (answers: Answers, unmounted: boolean) => void | Promise<unknown>;
  /** 取消请求 */
  onCancel?: () => void;
  /** 同屏已有别的黄色主按钮（如对话页的发送）：提交回答降为 secondary */
  secondaryEmphasis?: boolean;
}

type Draft = { selected: string | null; text: string };

const answerOf = (d: Draft | undefined): string[] => [d?.selected ?? '', d?.text.trim() ?? ''].filter((x) => x.length > 0);

/** ↑↓←→ step through the options, 1–9 jump to one; ⏎ or a click answers with it. */
function onOptionKey(e: KeyboardEvent<HTMLDivElement>) {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const opts = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="option"]')];
  const at = opts.indexOf(document.activeElement as HTMLElement);
  const to = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? at + 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? at - 1 : /^[1-9]$/.test(e.key) ? Number(e.key) - 1 : null;
  if (to == null) return;
  // The tasks page moves its list on ↑↓ from the document, also past the first and last option.
  e.preventDefault();
  e.stopPropagation();
  opts[to]?.focus();
}

export function QuestionBox({ question, now, compact, selected = null, text = '', onChange, onAnswer, onCancel, secondaryEmphasis }: QuestionBoxProps) {
  const { t } = useTranslation(['features', 'common']);
  const items = question.questions;
  const firstId = items[0]?.id ?? '';
  const [drafts, setDrafts] = useState<Record<string, Draft>>({ [firstId]: { selected, text } });
  const [from, setFrom] = useState({ selected, text });
  if (from.selected !== selected || from.text !== text) {
    setFrom({ selected, text });
    setDrafts((d) => ({ ...d, [firstId]: { selected, text } }));
  }
  const left = useCountdown(question.seconds_left, !question.resolved);
  const canSubmit = items.every((q) => answerOf(drafts[q.id]).length > 0);
  const oneTap = items.length === 1;
  const typed = (drafts[firstId]?.text.trim() ?? '') !== '';

  // An answer is held here for UNDO_S, then sent; leaving the page or the card going away sends it at once.
  const [held, setHeld] = useState<{ text: string; sending: boolean } | null>(null);
  const unsent = useRef<Answers | null>(null);
  const send = useRef(onAnswer);
  const alive = useRef(true);
  const root = useRef<HTMLFormElement>(null);
  const undoBtn = useRef<HTMLButtonElement>(null);
  const refocus = useRef<number | null>(null);
  useEffect(() => {
    send.current = onAnswer;
  });
  const go = (unmounted = false) => {
    const a = unsent.current;
    if (!a) return;
    unsent.current = null;
    setHeld((h) => h && { ...h, sending: true });
    void Promise.resolve(send.current?.(a, unmounted)).finally(() => {
      if (alive.current) setHeld(null);
    });
  };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      go(true);
    };
  }, []);
  useEffect(() => {
    if (!held || held.sending) return;
    undoBtn.current?.focus();
    const now = () => go();
    const id = setTimeout(now, UNDO_S * 1000);
    window.addEventListener('pagehide', now);
    return () => {
      clearTimeout(id);
      window.removeEventListener('pagehide', now);
    };
  }, [held]);
  useEffect(() => {
    if (held || refocus.current == null) return;
    const i = refocus.current;
    refocus.current = null;
    // Only when focus went nowhere (the undo key it was on is gone), not when the user moved it while the answer was out.
    const at = document.activeElement;
    if (at && at !== document.body && !root.current?.contains(at)) return;
    (i >= 0 ? root.current?.querySelectorAll<HTMLElement>('[role="option"]')[i] : root.current?.querySelector('textarea'))?.focus();
  }, [held]);

  const answer = (a: Answers, option: number) => {
    unsent.current = a;
    refocus.current = option;
    setHeld({ text: Object.values(a).flat().join(' │ '), sending: false });
  };
  const undo = () => {
    unsent.current = null;
    setHeld(null);
  };

  const update = (qid: string, next: Draft) => {
    setDrafts((d) => ({ ...d, [qid]: next }));
    if (qid === firstId) onChange?.(next);
  };
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (canSubmit && !held) answer(Object.fromEntries(items.map((q) => [q.id, answerOf(drafts[q.id])])), -1);
  };
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <form ref={root} data-stub="QuestionBox" className={styles.root} data-compact={compact || undefined} aria-label={question.title} onSubmit={submit}>
      <div className={styles.head}>
        {!compact && <h3 className={styles.title}>{question.title}</h3>}
        <span className={styles.time}>
          {question.seconds_left != null && <TimeLeft secondsLeft={left} />}
          <WaitMeter since={question.since} now={now} onPaper={compact} />
        </span>
      </div>
      {question.resolved ? (
        <p className={styles.done} role="status">
          {t('approval.question.answered')}
        </p>
      ) : held ? (
        <div className={styles.undo}>
          <Receipt>{t('approval.question.answeredWith', { answer: held.text })}</Receipt>
          {!held.sending && (
            <>
              <Btn ref={undoBtn} variant="text" size="sm" onClick={undo}>
                {t('common:actions.undo')}
              </Btn>
              <span className={styles.cap}>{t('approval.question.undoWithin', { seconds: UNDO_S })}</span>
            </>
          )}
        </div>
      ) : (
        <>
          {items.map((q, i) => {
            const d = drafts[q.id] ?? { selected: null, text: '' };
            return (
              <div key={q.id} className={styles.item}>
                {i > 0 && <h4 className={styles.title}>{q.question}</h4>}
                <div className={styles.options} role="listbox" aria-label={items.length > 1 ? t('approval.question.optionsFor', { question: q.question }) : t('approval.question.options')} onKeyDown={onOptionKey}>
                  {q.options.map((o, n) => (
                    <OptionRow
                      key={o.label}
                      label={o.description ? `${o.label} │ ${o.description}` : o.label}
                      size={compact ? 'desk' : 'main'}
                      selected={o.label === d.selected}
                      onClick={() => (oneTap ? answer({ [q.id]: answerOf({ selected: o.label, text: d.text }) }, n) : update(q.id, { selected: o.label === d.selected ? null : o.label, text: d.text }))}
                    />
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
            (onCancel || !oneTap || typed) && (
              <div className={styles.foot}>
                {(!oneTap || typed) && (
                  <Btn variant="primary" size="sm" disabled={!canSubmit} disabledReason={t('approval.question.needAnswer')} onClick={() => submit()}>
                    {t('approval.question.submit')}
                  </Btn>
                )}
                {onCancel && (
                  <Btn variant="text" size="sm" onClick={onCancel}>
                    {t('approval.question.cancel')}
                  </Btn>
                )}
              </div>
            )
          ) : (
            (onCancel || !oneTap || typed) && (
              <div className={styles.acts}>
                {onCancel && (
                  <Btn variant="secondary" onClick={onCancel}>
                    {t('approval.question.cancel')}
                  </Btn>
                )}
                {(!oneTap || typed) && (
                  <Btn variant={secondaryEmphasis ? 'secondary' : 'primary'} disabled={!canSubmit} disabledReason={t('approval.question.needAnswer')} onClick={() => submit()}>
                    {t('approval.question.submit')}
                  </Btn>
                )}
              </div>
            )
          )}
        </>
      )}
    </form>
  );
}
