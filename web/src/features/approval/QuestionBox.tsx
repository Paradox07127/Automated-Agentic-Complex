import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDuration, type Question } from '../../domain';
import { MINUTE } from '../../domain/units';
import { Btn, OptionRow, Receipt, TextArea } from '../../ui';
import { RadioPill } from '../../ui/game';
import styles from './QuestionBox.module.css';
import wait from './WaitMeter.module.css';

/** Seconds an answer can still be undone before it is sent. */
const UNDO_S = 5;

type Answers = Record<string, string[]>;

export interface QuestionBoxProps {
  question: Question;
  now: number;
  /** Per question id its option, its text or both. `unmounted`: the card is off the screen. The card takes no other answer until the promise settles. */
  onAnswer: (answers: Answers, unmounted: boolean) => void | Promise<unknown>;
  onCancel?: () => void;
  /** Under a task's step: the options as small capsules and the wait in words. */
  compact?: boolean;
}

type Draft = { selected: string | null; text: string };

const answerOf = (d: Draft | undefined): string[] => [d?.selected, d?.text.trim()].filter((x): x is string => !!x);

const OPTION = '[role="option"], [role="radio"]';

/** ↑↓←→ step through the options, 1–9 jump to one; ⏎ or a click answers with it. */
function onOptionKey(e: KeyboardEvent<HTMLDivElement>) {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const opts = [...e.currentTarget.querySelectorAll<HTMLElement>(OPTION)];
  const at = opts.indexOf(document.activeElement as HTMLElement);
  const to = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? at + 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? at - 1 : /^[1-9]$/.test(e.key) ? Number(e.key) - 1 : null;
  if (to == null) return;
  // The tasks page moves its list on ↑↓ from the document, also past the first and last option.
  e.preventDefault();
  e.stopPropagation();
  opts[to]?.focus();
}

/** 提问卡，1–3 题：一道题点选项就回答，文字用回车提交；多道题选完点「提交回答」。答案先留 5 秒可撤销再发出。 */
export function QuestionBox({ question, now, onAnswer, onCancel, compact }: QuestionBoxProps) {
  const { t } = useTranslation(['features', 'common']);
  const items = question.questions;
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const canSubmit = items.every((q) => answerOf(drafts[q.id]).length > 0);
  const oneTap = items.length === 1;
  const typed = !!drafts[items[0]?.id ?? '']?.text.trim();
  const waited = Math.max(0, now - question.since);
  const level = waited < 5 * MINUTE ? 1 : waited <= 30 * MINUTE ? 2 : 3;
  const duration = formatDuration(waited);

  // An answer is held here for UNDO_S, then sent; leaving the page or the card going away sends it at once.
  const [held, setHeld] = useState<{ text: string; sending: boolean } | null>(null);
  const unsent = useRef<Answers | null>(null);
  const send = useRef(onAnswer);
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
    void Promise.resolve(send.current(a, unmounted)).finally(() => setHeld(null));
  };
  useEffect(() => () => go(true), []);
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
    (i >= 0 ? root.current?.querySelectorAll<HTMLElement>(OPTION)[i] : root.current?.querySelector('textarea'))?.focus();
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

  const update = (qid: string, next: Draft) => setDrafts((d) => ({ ...d, [qid]: next }));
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
    <form ref={root} data-stub="QuestionBox" data-compact={compact || undefined} className={styles.root} aria-label={question.title} onSubmit={submit}>
      <div className={styles.head}>
        <h3 className={styles.title}>{question.title}</h3>
        <span className={styles.time}>
          {compact ? (
            t('approval.question.waited', { time: duration })
          ) : (
            <span data-stub="WaitMeter" className={wait.root} role="img" aria-label={t('approval.wait.label', { duration, level })}>
              <span className={wait.cells} aria-hidden="true">
                {[1, 2, 3].map((i) => (
                  <i key={i} className={i <= level ? wait.on : undefined} />
                ))}
              </span>
              <span className={wait.text}>{t('approval.wait.text', { duration })}</span>
            </span>
          )}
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
                <div className={styles.options} role={compact ? 'radiogroup' : 'listbox'} aria-label={items.length > 1 ? t('approval.question.optionsFor', { question: q.question }) : t('approval.question.options')} onKeyDown={onOptionKey}>
                  {q.options.map((o, n) => {
                    const selected = o.label === d.selected;
                    const pick = () => (oneTap ? answer({ [q.id]: answerOf({ selected: o.label, text: d.text }) }, n) : update(q.id, { selected: selected ? null : o.label, text: d.text }));
                    return compact ? (
                      <RadioPill key={o.label} label={o.description ? t('approval.question.option', { label: o.label, description: o.description }) : o.label} checked={selected} onSelect={pick} />
                    ) : (
                      <OptionRow key={o.label} label={o.description ? `${o.label} │ ${o.description}` : o.label} selected={selected} onClick={pick} />
                    );
                  })}
                </div>
                <TextArea
                  rows={2}
                  label={items.length > 1 ? t('approval.question.writeAnswerFor', { question: q.question }) : t('approval.question.writeAnswer')}
                  placeholder={t('approval.question.placeholder')}
                  value={d.text}
                  onChange={(text) => update(q.id, { selected: d.selected, text })}
                  onKeyDown={onKey}
                />
              </div>
            );
          })}
          {(onCancel || !oneTap || typed) && (
            <div className={styles.acts}>
              {onCancel && (
                <Btn variant="secondary" onClick={onCancel}>
                  {t('approval.question.cancel')}
                </Btn>
              )}
              {(!oneTap || typed) && (
                <Btn variant="primary" disabled={!canSubmit} disabledReason={t('approval.question.needAnswer')} onClick={() => submit()}>
                  {t('approval.question.submit')}
                </Btn>
              )}
            </div>
          )}
        </>
      )}
    </form>
  );
}
