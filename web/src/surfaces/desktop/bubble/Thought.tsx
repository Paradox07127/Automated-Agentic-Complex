import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { unmasked } from '../../../i18n/unmask';
import { Btn } from '../../../ui/Btn';
import type { PresenceThought } from '../tags/presence';
import { sayOrWhy } from './why';
import styles from './Bubble.module.css';

/** 想法: her latest thought, with her offer (sent as the user's 好 through `desktop.say`). Mounted anew for each thought. */
export function Thought({ thought: { id, text, offer, reply } }: { thought: PresenceThought }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const [sent, setSent] = useState<'idle' | 'busy' | 'sent' | { failed: string }>('idle');
  const send = async (words: string) => {
    setSent('busy');
    const failed = await sayOrWhy({ text: words, attachWindow: false, surface: 'thought_offer', replyTo: { kind: 'thought', id } });
    setSent(failed == null ? 'sent' : { failed });
  };
  return (
    <div className={styles.main} data-kind="thought">
      <div className={styles.row}>
        <p className={styles.text}>{unmasked(text)}</p>
      </div>
      {offer && reply && (
        <div className={styles.btns}>
          {sent === 'sent' ? (
            <span className={styles.note}>{t('bubble.sentToOperator')}</span>
          ) : (
            <Btn variant="primary" size="sm" loading={sent === 'busy'} onClick={() => void send(reply)}>
              {offer}
            </Btn>
          )}
        </div>
      )}
      {typeof sent === 'object' && <p className={styles.err}>{sent.failed}</p>}
    </div>
  );
}
