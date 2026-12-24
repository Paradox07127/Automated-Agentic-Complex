import { useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import { formatDuration, type Question } from '../../domain';
import { explain } from '../../domain/errorText';
import { MINUTE } from '../../domain/units';
import { Btn, Icon, TextArea } from '../../ui';
import { RadioPill } from '../../ui/game';
import { useToggleClip } from '../../ui/fx/ToggleClip';
import styles from './QuestionBox.module.css';
import wait from './WaitMeter.module.css';

type Answers = Record<string, string[]>;

export interface QuestionBoxProps {
  question: Question;
  now: number;
  /** Per question id its option, its text or both. The card takes no other answer until the promise settles. */
  onAnswer: (answers: Answers) => void | Promise<unknown>;
  onCancel?: () => void;
  /** Under a task's step: the options as small capsules and the wait in words. */
  compact?: boolean;
  /** What was picked and written here before. */
  draft?: Drafts | undefined;
  onDraft?: (drafts: Drafts) => void;
}

type Draft = { selected: string | null; text: string };
/** Per question id. */
export type Drafts = Record<string, Draft>;

const answerOf = (d: Draft | undefined): string[] => [d?.selected, d?.text.trim()].filter((x): x is string => !!x);

/** The answers agentd keeps, as they were picked and written. */
const keptDrafts = ({ questions, stuck }: Question): Drafts =>
  Object.fromEntries(!stuck ? [] : questions.map((q) => {
    const given = stuck.answers[q.id] ?? [];
    const selected = q.options.find((o) => o.label === given[0])?.label ?? null;
    return [q.id, { selected, text: given.slice(selected == null ? 0 : 1).join('\n') }];
  }));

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

/** 提问卡，1–3 题：一道题点选项就回答，文字用回车提交；多道题选完点「提交回答」。 */
export function QuestionBox({ question, now, onAnswer, onCancel, compact, draft, onDraft }: QuestionBoxProps) {
  const { t } = useTranslation(['features', 'common', 'chat']);
  const items = question.questions;
  const [changed, setDrafts] = useState<Drafts>(draft ?? {});
  const { stuck } = question;
  const drafts = { ...keptDrafts(question), ...changed };
  const canSubmit = items.every((q) => answerOf(drafts[q.id]).length > 0);
  const oneTap = items.length === 1;
  const typed = !!drafts[items[0]?.id ?? '']?.text.trim();
  const waited = Math.max(0, now - question.since);
  const level = waited < 5 * MINUTE ? 1 : waited <= 30 * MINUTE ? 2 : 3;
  const duration = formatDuration(waited);

  const [sending, setSending] = useState(false);
  const answer = (a: Answers) => {
    if (sending) return;
    setSending(true);
    void Promise.resolve(onAnswer(a)).finally(() => setSending(false));
  };

  const update = (qid: string, next: Draft) => {
    const all = { ...drafts, [qid]: next };
    setDrafts(all);
    onDraft?.(all);
  };
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (canSubmit) answer(Object.fromEntries(items.map((q) => [q.id, answerOf(drafts[q.id])])));
  };
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <form aria-busy={sending} data-stub="QuestionBox" data-compact={compact || undefined} className={styles.root} aria-label={question.title} onSubmit={submit}>
      <div className={styles.head}>
        <h3 className={styles.title}>{question.title}</h3>
        <span className={styles.time}>
          {waited < MINUTE ? null : compact ? (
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
      ) : (
        <>
          {items.map((q, i) => {
            const d = drafts[q.id] ?? { selected: null, text: '' };
            return (
              <div key={q.id} className={styles.item}>
                {i > 0 && <h4 className={styles.title}>{q.question}</h4>}
                <div className={styles.options} role={compact ? 'radiogroup' : 'listbox'} aria-label={items.length > 1 ? t('approval.question.optionsFor', { question: q.question }) : t('approval.question.options')} onKeyDown={onOptionKey}>
                  {q.options.map((o) => {
                    const selected = o.label === d.selected;
                    const pick = () => (oneTap ? answer({ [q.id]: answerOf({ selected: o.label, text: d.text }) }) : update(q.id, { selected: selected ? null : o.label, text: d.text }));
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
          {stuck && (
            <p className={styles.failed} role="alert">
              {t('chat:actions.failed', { what: t('chat:actions.resumeFailed'), reason: explain({ status: 500, code: stuck.error }).text })}
            </p>
          )}
          {(onCancel || !oneTap || typed || stuck) && (
            <div className={styles.acts}>
              {onCancel && (
                <Btn variant="secondary" onClick={onCancel}>
                  {t('approval.question.cancel')}
                </Btn>
              )}
              {(!oneTap || typed || stuck) && (
                <Btn variant="primary" loading={sending} disabled={!canSubmit} disabledReason={t('approval.question.needAnswer')} onClick={() => submit()}>
                  {t(stuck ? 'common:actions.continue' : 'approval.question.submit')}
                </Btn>
              )}
            </div>
          )}
        </>
      )}
    </form>
  );
}

function OptionRow({ label, selected, onClick }: { label: string; selected: boolean; onClick: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useToggleClip(ref, selected, gameClips.snsCellSelectIn, null);
  return (
    <button ref={ref} type="button" role="option" aria-selected={selected} className={styles.opt} data-stub="OptionRow" onClick={onClick}>
      <span className={styles.face} data-g="sel" aria-hidden="true" />
      <span className={styles.frame} data-g="selFrame" aria-hidden="true" />
      <span className={styles.dot}>{selected && <Icon name="check" size={14} />}</span>
      <span className={styles.optName}>{label}</span>
    </button>
  );
}
