import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { messageBlocks } from '../../../features/message';
import type { NavTarget } from '../../../shell/nav';
import { Btn } from '../../../ui/Btn';
import { failOf, isLive, type Bar } from '../comm/commReducer';
import { sayOrWhy } from './why';
import styles from './Bubble.module.css';

/** Her line's words, or 思考中 for the screen reader while she thinks; the squares while she thinks or streams. */
function LineText({ bar }: { bar: Bar }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const streaming = bar.phase === 'streaming';
  const words = useMemo(() => messageBlocks(bar.text, streaming, false), [bar.text, streaming]);
  return (
    <>
      {bar.phase === 'thinking' ? <span className={styles.sr}>{t('common:status.thinking')}</span> : words}
      {isLive(bar) && (
        <span className={styles.dots} aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      )}
    </>
  );
}

/** What follows her line: that the network is lost, why it failed, 重试 or its next step through `go`, and 查看详情, that it was cut off, or that it was not saved. */
function LineEnd({ bar, go, retry, onRead }: { bar: Bar; go: (to: NavTarget) => void; retry: (() => void) | undefined; onRead: (() => void) | undefined }) {
  const { t } = useTranslation(['surfaces', 'common', 'domain', 'plugins']);
  const fail = bar.phase === 'error' ? failOf(bar) : null;
  const next = retry ? null : fail?.next;
  return (
    <>
      {fail && <p className={styles.err} data-why="">{fail.reason}</p>}
      {fail && (next || retry || onRead) && (
        <span className={styles.acts}>
          {next && <Btn variant="secondary" size="sm" onClick={() => go(next.to)}>{next.label}</Btn>}
          {retry && <Btn variant="secondary" size="sm" onClick={retry}>{t('common:actions.retry')}</Btn>}
          {onRead && <Btn variant="text" size="sm" onClick={onRead}>{t('common:actions.viewDetails')}</Btn>}
        </span>
      )}
      {bar.offline && isLive(bar) && <p className={styles.note}>{t('domain:reply.reconnecting')}</p>}
      {bar.phase === 'interrupted' && <p className={styles.note}>{t('bubble.interrupted')}</p>}
      {bar.unsaved && <p className={styles.note}>{t('domain:reply.unsaved')}</p>}
    </>
  );
}

/** The offer of her thought, sent as the user's words (`reply`) through `desktop.say`. */
function Offer({ id, offer, reply }: { id: string; offer: string; reply: string }) {
  const { t } = useTranslation('surfaces');
  const [sent, setSent] = useState<'idle' | 'busy' | 'sent' | { failed: string }>('idle');
  const send = async () => {
    setSent('busy');
    const failed = await sayOrWhy({ text: reply, shown: offer, surface: 'thought_offer', reply_to: { kind: 'thought', id } });
    setSent(failed == null ? 'sent' : { failed });
  };
  return (
    <>
      <div className={styles.btns}>
        {sent === 'sent' ? (
          <span className={styles.note}>{t('bubble.sentToOperator')}</span>
        ) : (
          <Btn variant="primary" size="sm" loading={sent === 'busy'} onClick={() => void send()}>
            {offer}
          </Btn>
        )}
      </div>
      {typeof sent === 'object' && <p className={styles.err}>{sent.failed}</p>}
    </>
  );
}

/** Whether her line has words, a live indicator, a status note or a thought offer to draw inside the text bubble. */
export const hasSpeech = (bar: Bar, thinks = false) =>
  isLive(bar) || bar.text.trim() !== '' || bar.phase === 'error' || bar.phase === 'interrupted' || bar.unsaved === true || Boolean(thinks && bar.offer && bar.reply);

/**
 * Her line as radio chatter, five lines at most but in the talk window. Streaming, the view follows the newest words; once
 * finished it stays at the end, scrolls, and `onOpen` shows it whole.
 * An error says why, with 重试 or its next step through `go` and, through `onRead`, 查看详情. `thinks`: the thought she has now, with its offer.
 */
export function Speech({ bar, thinks, onOpen, go, retry, onRead }: { bar: Bar; thinks?: boolean; onOpen?: () => void; go: (to: NavTarget) => void; retry: (() => void) | undefined; onRead?: () => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const body = useRef<HTMLDivElement>(null);
  const [clamped, setClamped] = useState(false);
  const streamed = useRef(false);
  const live = isLive(bar);
  const showWords = live || bar.text.trim() !== '';
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    // The pass that ends a stream still scrolls to its end.
    if (bar.phase === 'streaming' || streamed.current) el.scrollTop = el.scrollHeight;
    streamed.current = bar.phase === 'streaming';
    const dots = el.querySelector<HTMLElement>(`.${styles.dots}`);
    const measure = () => {
      setClamped(el.scrollHeight > el.clientHeight + 1);
      // Where the last row leaves the squares no room, they wait for the next word.
      if (dots) dots.style.visibility = dots.getBoundingClientRect().right > el.getBoundingClientRect().right ? 'hidden' : '';
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [bar.id, bar.phase, bar.text, showWords]);

  return (
    <div className={styles.main} data-kind={thinks ? 'thought' : 'speech'} data-phase={bar.phase} role="status" aria-live="polite">
      {showWords && (
        <div
          ref={body}
          key={bar.id}
          className={styles.say}
          data-fade={clamped && live ? '' : undefined}
          tabIndex={clamped && !live ? 0 : undefined}
          aria-label={clamped && !live ? t('bubble.fullReply') : undefined}
        >
          <LineText bar={bar} />
        </div>
      )}
      <LineEnd bar={bar} go={go} retry={retry} onRead={onRead} />
      {thinks && bar.offer && bar.reply && <Offer id={bar.id} offer={bar.offer} reply={bar.reply} />}
      {onOpen && clamped && !live && (
        <span className={styles.more} data-region=""><Btn size="sm" variant="secondary" onClick={onOpen}>{t('bubble.expand')}</Btn></span>
      )}
    </div>
  );
}
