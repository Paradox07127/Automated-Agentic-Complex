import { useState } from 'react';
import { getBridge, type SayResult } from '../../../bridge';
import { Btn } from '../../../ui/Btn';
import type { PresenceThought } from '../tags/presence';
import { why } from './why';
import styles from './Bubble.module.css';

type Offer = 'idle' | 'busy' | 'sent' | { failed: string };

function sayFailure(r: Extract<SayResult, { ok: false }>): string {
  if (r.reason === 'agentd') return '后台服务未运行';
  if (r.reason === 'kernel') return '执行内核未就绪';
  return r.detail ?? '后台服务未接收该请求';
}

/** 想法: her latest thought, once per thought, with her offer (sent as the user's 好 through `desktop.say`). */
export function Thought({ thought: shown, composing }: { thought: PresenceThought; composing: boolean }) {
  const [offer, setOffer] = useState<{ id: string; state: Offer } | null>(null);
  const sent = offer?.id === shown.id ? offer.state : 'idle';

  const send = async (at: string, text: string) => {
    setOffer({ id: at, state: 'busy' });
    let r: SayResult;
    try {
      r = await getBridge().desktop.say({
        text,
        attachWindow: false,
        noMemory: false,
        surface: 'thought_offer',
        replyTo: { kind: 'thought', id: at },
      });
    } catch (e) {
      r = { ok: false, reason: 'rejected', detail: why(e) };
    }
    setOffer({ id: at, state: r.ok ? 'sent' : { failed: sayFailure(r) } });
  };

  const offered = shown.offer && shown.reply ? shown : null;
  return (
    <div className={styles.main} data-kind="thought">
      <div className={styles.row}>
        <p className={styles.text}>{shown.text}</p>
      </div>
      {!composing && offered && (
        <div className={styles.btns}>
          {sent === 'sent' ? (
            <span className={styles.note}>已发送至角色</span>
          ) : (
            <Btn variant="primary" size="sm" loading={sent === 'busy'} onClick={() => void send(offered.id, offered.reply ?? '')}>
              {offered.offer}
            </Btn>
          )}
        </div>
      )}
      {typeof sent === 'object' && <p className={styles.err}>发送失败：{sent.failed}</p>}
    </div>
  );
}
