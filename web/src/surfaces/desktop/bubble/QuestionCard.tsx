import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { appNow } from '../../../bridge/clock';
import type { CardAction, Question } from '../../../domain';
import { QuestionBox, type Drafts } from '../../../features/approval';
import { PopWin } from '../../../ui/game';
import { FoldKey, Tail, type TailSide } from './ConfirmCard';
import styles from './ConfirmCard.module.css';

interface QuestionCardProps {
  question: Question;
  /** What else waits behind this one. */
  more: number;
  tail: TailSide;
  act: (a: CardAction) => void | Promise<unknown>;
  /** Why the last answer did not go out. */
  note: string | null;
  /** Its text field was pressed: the panel needs the key. */
  onWrite: () => void;
  /** Escape, or the focus went nowhere else in the panel: the key can go back. */
  onLeave: () => void;
  /** It has the focus, so nothing should take its place. */
  onHold: (held: boolean) => void;
  draft: Drafts | undefined;
  onDraft: (drafts: Drafts) => void;
}

/** 等你回答: her question with its answers; ✕ folds it into the status mark's count. */
export function QuestionCard({ question, more, tail, act, note, onWrite, onLeave, onHold, draft, onDraft }: QuestionCardProps) {
  const { t } = useTranslation('surfaces');
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    onHold(focused);
    return () => onHold(false);
  }, [focused]);
  return (
    <div
      className={styles.confirm}
      data-region=""
      onMouseDown={(e) => e.target instanceof HTMLTextAreaElement && onWrite()}
      onKeyDown={(e) => e.key === 'Escape' && !e.nativeEvent.isComposing && onLeave()}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget)) return;
        setFocused(false);
        // Without the page's focus, another app already has the keyboard.
        if (!e.relatedTarget && document.hasFocus()) onLeave();
      }}
    >
      <PopWin
        title={more > 0 ? `${t('track.needOne')} │ ${t('confirm.more', { count: more })}` : t('track.needOne')}
        tail={<Tail to={tail} />}
        close={<FoldKey onClick={() => act({ type: 'collapse', id: question.id })} />}
      >
        <QuestionBox question={question} now={appNow()} compact draft={draft} onDraft={onDraft} onAnswer={(answers) => act({ type: 'answer', id: question.id, expected_version: question.revision, answers })} />
        {note && <span className={styles.note} role="alert">{note}</span>}
      </PopWin>
    </div>
  );
}
