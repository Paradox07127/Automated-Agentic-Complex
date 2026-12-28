import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { post } from '../../../bridge/agentd';
import type { DesktopState } from '../../../bridge/protocol';
import { QuickInput } from '../cmd/input/QuickInput';
import type { Attachment } from '../cmd/input/selection';
import type { OpenInput, SentLine } from './useQuickInput';
import { pageQuery } from '../../../ui/pageQuery';
import { opensFiles } from '../../../data/runtime';
import { offReason } from '../../../shell/switches';
import styles from './Bubble.module.css';

interface BubbleInputProps {
  open: OpenInput;
  /** Something was said: the talk window's input row, not the capsule. */
  inWindow: boolean;
  state: (Pick<DesktopState, 'plugins' | 'character'> & { pips: Pick<DesktopState['pips'], 'voice'> }) | null;
  /** Her engine, once read. */
  engine: string | undefined;
  attachment: Attachment | null;
  onDrop: () => void;
  /** Esc or the box's own ✕. */
  onClose: () => void;
  /** 结束 beside the talk window's input. */
  onEnd: () => void;
  /** A line went out at `since`: the box starts afresh for the next one. */
  onSent: (text: string, since: number, line?: SentLine) => void;
  /** Why a drop was not taken, to show for a moment. */
  onNote: (text: string) => void;
}

/** 快速输入, alone or in the talk window's input row; each open starts from its prefill or the draft esc kept, and only its first line
 *  answers what 回复 quoted. */
export function BubbleInput({ open, inWindow, state, engine, attachment, onDrop, onClose, onEnd, onSent, onNote }: BubbleInputProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins', 'chat']);
  // Where her engine opens no files a drop says so as the chat's does.
  const refuses = state != null && !opensFiles(state.plugins.includes('personal_agent'), engine);
  const [still] = useState(() => pageQuery().get('still') === '1');
  const [sent, setSent] = useState({ id: '', count: 0 });
  const rounds = sent.id === open.id ? sent.count : 0;
  // Wait for the desktop's switches before warming a new input. A failed warm-up is reported on send.
  const chatOn = state?.plugins.includes('light_ai');
  useEffect(() => {
    if (chatOn) void post('/chat/prewarm', {}).catch(() => {});
  }, [chatOn, open.id, rounds]);
  const first = rounds === 0;
  return (
    <div
      className={styles.input}
      data-slot="input"
      onDragOver={(e) => refuses && e.dataTransfer.types.includes('Files') && e.preventDefault()}
      onDrop={(e) => {
        if (!refuses || e.dataTransfer.files.length === 0) return;
        e.preventDefault();
        onNote(t('chat:composer.noAttach', { reason: offReason('personal_agent') }));
      }}
    >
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
        onEnd={onEnd}
        onSent={(text, since, line) => {
          onSent(text, since, line);
          setSent({ id: open.id, count: rounds + 1 });
        }}
      />
    </div>
  );
}
