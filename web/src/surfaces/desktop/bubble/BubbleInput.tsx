import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DesktopState } from '../../../bridge';
import { inputPreset } from '../cmd/input/demo';
import { QuickInput } from '../cmd/input/QuickInput';
import type { Attachment } from '../cmd/input/selection';
import type { OpenInput } from './useQuickInput';
import { pageQuery } from '../../../ui/pageQuery';
import styles from './Bubble.module.css';

export interface BubbleInputProps {
  open: OpenInput;
  /** Something was said: the 通讯窗's input row, not the capsule. */
  inComm: boolean;
  state: DesktopState | null;
  attachment: Attachment | null;
  onDrop: () => void;
  /** Esc or the box's own ✕. */
  onClose: () => void;
  /** A line went out: the box starts afresh for the next one. */
  onSent: (text: string) => void;
}

/** 快速输入 in the 通讯窗's input row; each open starts from its prefill or the draft esc kept, and only its first line
 *  answers what 回复 quoted. */
export function BubbleInput({ open, inComm, state, attachment, onDrop, onClose, onSent }: BubbleInputProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const [q] = useState(pageQuery);
  const preset = window.agenticComplex ? undefined : inputPreset(q.get('demo'));
  const [sent, setSent] = useState({ n: 0, count: 0 });
  const rounds = sent.n === open.n ? sent.count : 0;
  const first = rounds === 0;
  return (
    <div className={styles.input} data-slot="input">
      <QuickInput
        key={`${open.n}.${rounds}`}
        role={state?.character?.name ?? t('common:nav.operator')}
        kind={inComm ? 'comm' : 'capsule'}
        prefill={first ? open.prefill : undefined}
        voice={state?.pips.voice === 'on'}
        recording={state?.dock?.talking === true}
        autoFocus={q.get('still') !== '1'}
        look={state?.plugins.includes('screen_reading') ?? false}
        initial={open.n === 1 && first ? preset : undefined}
        attachment={attachment}
        surface={first && open.quote ? 'bubble_reply' : 'quick_input'}
        replyTo={first ? open.replyTo : undefined}
        onDrop={onDrop}
        onClose={onClose}
        onSent={(text) => {
          onSent(text);
          setSent({ n: open.n, count: rounds + 1 });
        }}
      />
    </div>
  );
}
