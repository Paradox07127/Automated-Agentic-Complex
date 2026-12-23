import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { appNow } from '../../bridge/clock';
import { unmarked } from '../../domain/markers';
import { failedOf, modelTrouble, NEXT } from '../../domain/replyFailure';
import { FixActions } from '../../features/fix';
import { TroubleLink } from '../../features/help';
import { useDevMode } from '../../shell/devMode';
import { navigate } from '../../shell/nav';
import { Btn } from '../../ui';
import { Bubble } from '../../ui/game';
import type { SendResult } from './Composer';
import type { MessageMenuProps } from './MessageMenu';
import { useRowIn } from './motion';
import { SideMessage } from './SideMessage';
import { TextMessage } from './TextMessage';
import type { LiveReply } from './useChatFeed';
import styles from './Messages.module.css';

/** The next step offered under a failure of `code`; one into diagnostics only in dev mode. */
export function nextOf(code: string, dev: boolean) {
  const next = NEXT[code];
  return next && (next.to.page !== 'diag' || dev) ? next : undefined;
}

interface LiveTailProps extends Pick<MessageMenuProps, 'onOpenTrace'> {
  /** 引用回复 on the user's half (`user`) or her reply (`reply`) of line `r`. */
  onQuote?: (r: LiveReply, part: 'user' | 'reply', text: string) => void;
  /** Lines sent from here whose turn is not in `/turns` yet. */
  replies: LiveReply[];
  roleName: string;
  /** Her head picture beside her live replies; without it a grey square. */
  headUrl?: string;
  frontTitle: string | null;
  /** The feed lost events while a reply was coming in. */
  incomplete: boolean;
  /** 「已完成 · 通过」 for this conversation's latest run end, if one came by. */
  runEnd: string | null;
  onFront: () => void;
  onQueue: (text: string) => void;
  /** Why 派发任务 is off, else null. */
  queueOff?: string | null;
  /** Sends a failed line's text again as a new line. */
  onRetry: (reply: LiveReply) => Promise<SendResult>;
  /** A line of this topic is being sent: 重试 waits for it. */
  sending: boolean;
  /** 语音 is on without a voice model: the last reply, once ended, says it came as text only. */
  textOnly?: boolean;
}

/** How long she may think before the band says a slow model can take longer, in ms. */
const LONG_THINK_MS = 10_000;

/** Typing bubble before her first character: three dots in her thinking bubble, and a band under it that says so (and, from `since` + LONG_THINK_MS, that a slow model takes longer). */
function Thinking({ headUrl, roleName, since }: { headUrl: string | undefined; roleName: string; since: number }) {
  const { t } = useTranslation('chat');
  const row = useRowIn<HTMLDivElement>(true);
  const [long, setLong] = useState(() => appNow() - since >= LONG_THINK_MS);
  useEffect(() => {
    if (long) return;
    const timer = setTimeout(() => setLong(true), since + LONG_THINK_MS - appNow());
    return () => clearTimeout(timer);
  }, [long, since]);
  return (
    <>
      <div ref={row} className={styles.msg} data-g="cell" data-first="" data-new="">
        <Bubble headLook="square" kind="think" head={headUrl} name={roleName}>
          <span className={styles.typing}>
            <i aria-hidden="true" />
            <i aria-hidden="true" />
            <i aria-hidden="true" />
          </span>
        </Bubble>
      </div>
      <p className={styles.note} role="status">
        {t(long ? 'stream.thinkingLong' : 'stream.thinking', { name: roleName })}
      </p>
    </>
  );
}

/** The end of the stream: each line sent here with its live reply, then the run end (end line) and a gap note (system band). */
export function LiveTail({ replies, roleName, headUrl, frontTitle, incomplete, runEnd, onFront, onQueue, queueOff, onRetry, sending, onQuote, textOnly, onOpenTrace }: LiveTailProps) {
  const { t } = useTranslation(['chat', 'common', 'domain']);
  const dev = useDevMode();
  // Lines whose 重试 is going ('going') or went ('sent'): each is sent again once; a retry the user called off ('kept') may be asked again.
  const [retried, setRetried] = useState<Record<string, 'going' | 'sent'>>({});
  /** Lines whose model service text is unfolded under 详情. */
  const [raw, setRaw] = useState<Record<string, boolean>>({});
  const retry = (r: LiveReply) => {
    if (sending || retried[r.line_id]) return;
    setRetried((m) => ({ ...m, [r.line_id]: 'going' }));
    void onRetry(r).then((res) => setRetried((m) => (res === 'sent' ? { ...m, [r.line_id]: 'sent' } : Object.fromEntries(Object.entries(m).filter(([id]) => id !== r.line_id)))));
  };
  return (
    <>
      {replies.map((r, i) => {
        const text = r.text || unmarked(r.items, r.final);
        const failed = !r.cancelled && r.error ? failedOf(r) : null;
        const next = failed?.code ? nextOf(failed.code, dev) : undefined;
        const thinking = r.note == null && !r.final && !text && !r.failure;
        // agentd takes a quote only of a turn in its history: one answered by a server line_id, kept when its line ends.
        const quote = (part: 'user' | 'reply') => (onQuote && r.final && !r.line_id.startsWith('local-') ? { onQuote: (q: string) => onQuote(r, part, q) } : {});
        return (
          <div key={r.key ?? r.line_id} data-live={r.line_id}>
            <TextMessage mine fresh at={r.at} text={r.said} roleName={roleName} onOpenTrace={onOpenTrace} {...quote('user')} />
            {r.note != null ? (
              <p className={styles.note}>{r.note}</p>
            ) : r.side ? (
              <SideMessage at={r.at} text={text} streaming={!r.final} roleName={roleName} headUrl={headUrl} frontTitle={frontTitle} onFront={onFront} onQueue={() => onQueue(r.said)} queueOff={queueOff} onOpenTrace={onOpenTrace} {...quote('reply')} />
            ) : (
              !thinking && (text || !r.final) && <TextMessage mine={false} fresh at={r.at} text={text} roleName={roleName} headUrl={headUrl} streaming={!r.final} turnId={r.line_id} textOnly={!!textOnly && i === replies.length - 1 && r.final && !r.error && !r.cancelled && text.trim() !== ''} guideActions={r.guide_actions} onOpenTrace={onOpenTrace} {...quote('reply')} />
            )}
            {thinking && <Thinking headUrl={headUrl} roleName={roleName} since={r.at} />}
            {r.cancelled && <p className={styles.note}>■ {t('common:status.canceled')}</p>}
            {r.final && !r.cancelled && !r.error && !r.asking && r.note == null && !r.side && !text.trim() && !r.guide_actions?.length && <p className={styles.note}>■ {t('domain:reply.empty')}</p>}
            {failed && (
              <p className={styles.note}>
                ■ {failed.reason}
                {next && (
                  <Btn size="sm" variant="text" onClick={() => navigate(next.to)}>
                    {next.label}
                  </Btn>
                )}
                {retried[r.line_id] !== 'sent' && (
                  <Btn size="sm" variant="text" loading={sending || retried[r.line_id] === 'going'} onClick={() => retry(r)}>
                    {t('common:actions.retry')}
                  </Btn>
                )}
                {/* The next step's settings row opens the engine and tests it; the stored turn offers neither beside it. */}
                {failed.code && <FixActions code={failed.code} omit={next?.to.page === 'settings' ? ['open_kernel', 'retest_model'] : undefined} />}
                {modelTrouble(failed.code) && <TroubleLink entry="model-offline" />}
                {dev && failed.detail && (
                  <Btn size="sm" variant="text" aria-expanded={!!raw[r.line_id]} onClick={() => setRaw((m) => ({ ...m, [r.line_id]: !m[r.line_id] }))}>
                    {t('common:actions.details')}
                  </Btn>
                )}
                {dev && failed.detail && raw[r.line_id] && <span className={styles.cause}>{failed.detail}</span>}
              </p>
            )}
          </div>
        );
      })}
      {incomplete && <p className={styles.note}>{t('stream.incomplete')}</p>}
      {runEnd && (
        <p className={styles.endline}>
          <span className={styles.endText}>{runEnd}</span>
          <i className={styles.endDeco} aria-hidden="true" />
        </p>
      )}
    </>
  );
}
