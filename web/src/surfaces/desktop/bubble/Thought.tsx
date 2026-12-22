import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { unmasked } from '../../../i18n/unmask';
import { getBridge, type SayResult } from '../../../bridge';
import { Btn } from '../../../ui/Btn';
import type { PresenceThought } from '../tags/presence';
import { why } from './why';
import styles from './Bubble.module.css';

type Offer = 'idle' | 'busy' | 'sent' | { failed: string };

export function sayFailure(r: Extract<SayResult, { ok: false }>): string {
  if (r.reason === 'agentd') return i18next.t('surfaces:agentd.notRunning');
  if (r.reason === 'kernel') return i18next.t('surfaces:agentd.kernelNotReady');
  if (r.code === 'plugin_off') return i18next.t('surfaces:quickInput.pluginOff');
  return r.detail ?? i18next.t('surfaces:bubble.notAccepted');
}

/** 想法: her latest thought, once per thought, with her offer (sent as the user's 好 through `desktop.say`). */
export function Thought({ thought: shown }: { thought: PresenceThought }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const [offer, setOffer] = useState<{ id: string; state: Offer } | null>(null);
  const sent = offer?.id === shown.id ? offer.state : 'idle';

  const send = async (at: string, text: string) => {
    setOffer({ id: at, state: 'busy' });
    let r: SayResult;
    try {
      r = await getBridge().desktop.say({
        text,
        attachWindow: false,
        surface: 'thought_offer',
        replyTo: { kind: 'thought', id: at },
      });
    } catch (e) {
      r = { ok: false, reason: 'rejected', detail: why(e) };
    }
    setOffer({ id: at, state: r.ok ? 'sent' : { failed: r.reason === 'agentd' || r.reason === 'kernel' ? t(`bubble.offerFailed.${r.reason}`) : t('shared.sendFailed', { reason: sayFailure(r) }) } });
  };

  const offered = shown.offer && shown.reply ? { id: shown.id, offer: shown.offer, reply: shown.reply } : null;
  return (
    <div className={styles.main} data-kind="thought">
      <div className={styles.row}>
        <p className={styles.text}>{unmasked(shown.text)}</p>
      </div>
      {offered && (
        <div className={styles.btns}>
          {sent === 'sent' ? (
            <span className={styles.note}>{t('bubble.sentToOperator')}</span>
          ) : (
            <Btn variant="primary" size="sm" loading={sent === 'busy'} onClick={() => void send(offered.id, offered.reply)}>
              {offered.offer}
            </Btn>
          )}
        </div>
      )}
      {typeof sent === 'object' && <p className={styles.err}>{sent.failed}</p>}
    </div>
  );
}
