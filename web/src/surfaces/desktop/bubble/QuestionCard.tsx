import { useTranslation } from 'react-i18next';
import { appNow } from '../../../bridge/clock';
import type { CardAction, Question } from '../../../domain';
import { QuestionBox } from '../../../features/approval';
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
}

/** 等你回答: her question with its answers; ✕ folds it into the status mark's count. */
export function QuestionCard({ question, more, tail, act, note, onWrite }: QuestionCardProps) {
  const { t } = useTranslation('surfaces');
  return (
    <div className={styles.confirm} data-region="" onMouseDown={(e) => e.target instanceof HTMLTextAreaElement && onWrite()}>
      <PopWin
        title={more > 0 ? `${t('track.needOne')} │ ${t('confirm.more', { count: more })}` : t('track.needOne')}
        tail={<Tail to={tail} />}
        close={<FoldKey onClick={() => act({ type: 'collapse', id: question.id })} />}
      >
        <QuestionBox question={question} now={appNow()} compact onAnswer={(answers) => act({ type: 'answer', id: question.id, expected_version: question.revision, answers })} />
        {note && <span className={styles.note} role="alert">{note}</span>}
      </PopWin>
    </div>
  );
}
