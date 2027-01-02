import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { post } from '../../../bridge/agentd';
import type { DesktopState } from '../../../bridge/protocol';
import { usePresence } from '../hooks/usePresence';
import { QuickInput } from '../cmd/input/QuickInput';
import type { Attachment } from '../cmd/input/selection';
import type { OpenInput, SentLine } from './useQuickInput';
import { pageQuery } from '../../../ui/pageQuery';
import styles from './Bubble.module.css';

interface BubbleInputProps {
  open: OpenInput;
  /** Something was said: the talk window's input row, not the capsule. */
  inWindow: boolean;
  state: (Pick<DesktopState, 'plugins' | 'character' | 'hidden'> & { pips: Pick<DesktopState['pips'], 'voice'> }) | null;
  attachment: Attachment | null;
  onDrop: () => void;
  /** A press on the field: once another window of the app had the keyboard, a click alone does not bring it back to the panel. */
  onWrite: () => void;
  /** Esc or the box's own ✕. */
  onClose: () => void;
  /** 停止 while she says something. */
  stop?: ReactNode;
  /** 结束 beside the talk window's input. */
  onEnd: () => void;
  /** A line went out at `since`: the box starts afresh for the next one. */
  onSent: (text: string, since: number, line?: SentLine) => void;
}

/** 快速输入, alone or in the talk window's input row; each open starts from its prefill or the draft esc kept, and only its first line
 *  answers what 回复 quoted. */
export function BubbleInput({ open, inWindow, state, attachment, onDrop, onWrite, onClose, stop, onEnd, onSent }: BubbleInputProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const [still] = useState(() => pageQuery().get('still') === '1');
  const [sent, setSent] = useState({ id: '', count: 0 });
  const rounds = sent.id === open.id ? sent.count : 0;
  // Wait for the desktop's switches, and for word that no program answers, before warming a new input; not while she is hidden. A failed warm-up is reported on send.
  const presence = usePresence();
  const sheAnswers = state?.plugins.includes('light_ai') && !state.hidden && presence?.answering === null;
  useEffect(() => {
    if (sheAnswers) void post('/chat/prewarm', {}).catch(() => {});
  }, [sheAnswers, open.id, rounds]);
  const first = rounds === 0;
  return (
    <div className={styles.input} data-slot="input" onMouseDown={(e) => e.target instanceof HTMLTextAreaElement && onWrite()}>
      <QuickInput
        key={`${open.id}.${rounds}`}
        role={state?.character?.name ?? t('common:nav.operator')}
        kind={inWindow ? 'row' : 'capsule'}
        prefill={first ? open.prefill : undefined}
        voice={state?.pips.voice === 'on'}
        autoFocus={!still}
        look={state?.plugins.includes('screen_reading') ?? false}
        attachment={attachment}
        surface={first && open.quote ? 'bubble_reply' : 'quick_input'}
        replyTo={first ? open.replyTo : undefined}
        onDrop={onDrop}
        onClose={onClose}
        stop={stop}
        onEnd={onEnd}
        onSent={(text, since, line) => {
          onSent(text, since, line);
          setSent({ id: open.id, count: rounds + 1 });
        }}
      />
    </div>
  );
}
