import { useTranslation } from 'react-i18next';
import { unmarked } from '../../domain/markers';
import { failedOf, NEXT } from '../../domain/replyFailure';
import { FixActions } from '../../features/fix';
import { useDevMode } from '../../shell/devMode';
import { navigate } from '../../shell/nav';
import { Btn } from '../../ui';
import { Bubble } from '../../ui/game';
import type { MessageMenuProps } from './MessageMenu';
import { useRowIn } from './motion';
import { SideMessage } from './SideMessage';
import { TextMessage } from './TextMessage';
import type { LiveReply } from './useChatFeed';
import styles from './Messages.module.css';

export interface LiveTailProps extends MessageMenuProps {
  /** Lines sent from here whose turn is not in `/turns` yet. */
  replies: LiveReply[];
  roleName: string;
  /** Her head picture beside her live replies; without it the first character of `roleName`. */
  headUrl?: string | undefined;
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
  onRetry: (reply: LiveReply) => void;
}

/** Typing bubble before her first character: three dots in her thinking bubble; the words stay for screen readers. */
function Thinking({ roleName, headUrl }: { roleName: string; headUrl: string | undefined }) {
  const { t } = useTranslation('common');
  const row = useRowIn<HTMLDivElement>(true);
  return (
    <div ref={row} className={styles.msg} data-g="cell" data-first="" data-new="">
      <Bubble kind="think" head={headUrl} name={roleName}>
        <span className={styles.typing}>
          <i aria-hidden="true" />
          <i aria-hidden="true" />
          <i aria-hidden="true" />
          <span className={styles.sr}>{t('status.thinking')}</span>
        </span>
      </Bubble>
    </div>
  );
}

/** The end of the stream: each line sent here with its live reply, then the run end (end line) and a gap note (system band). */
export function LiveTail({ replies, roleName, headUrl, frontTitle, incomplete, runEnd, onFront, onQueue, queueOff, onRetry, ...menu }: LiveTailProps) {
  const { t } = useTranslation(['chat', 'common']);
  const dev = useDevMode();
  return (
    <>
      {replies.map((r) => {
        const text = r.text || unmarked(r.items, r.final);
        const failed = !r.cancelled && r.error ? failedOf(r) : null;
        const rawNext = failed?.code ? NEXT[failed.code] : undefined;
        const next = rawNext && (rawNext.to.page !== 'diag' || dev) ? rawNext : undefined;
        const thinking = r.note == null && !r.final && !text && !r.failure;
        return (
          <div key={r.key ?? r.line_id} data-live={r.line_id}>
            <TextMessage mine fresh at={r.at} text={r.said} roleName={roleName} {...menu} />
            {r.note != null ? (
              <p className={styles.note}>{r.note}</p>
            ) : r.side ? (
              <SideMessage fresh at={r.at} text={text} streaming={!r.final} roleName={roleName} headUrl={headUrl} frontTitle={frontTitle} onFront={onFront} onQueue={() => onQueue(r.said)} queueOff={queueOff} {...menu} />
            ) : (
              !thinking && (text || !r.final) && <TextMessage mine={false} fresh at={r.at} text={text} roleName={roleName} headUrl={headUrl} streaming={!r.final} turnId={r.line_id} {...menu} />
            )}
            {thinking && <Thinking roleName={roleName} headUrl={headUrl} />}
            {r.cancelled && <p className={styles.note}>■ {t('common:status.canceled')}</p>}
            {failed && (
              <p className={styles.note}>
                ■ {failed.reason}
                {next && (
                  <Btn size="sm" variant="text" onClick={() => navigate(next.to)}>
                    {next.label}
                  </Btn>
                )}
                {r.failure?.retryable && (
                  <Btn size="sm" variant="text" onClick={() => onRetry(r)}>
                    {t('common:actions.retry')}
                  </Btn>
                )}
                {failed.code && <FixActions code={failed.code} omit={next?.to.page === 'settings' ? ['open_kernel'] : undefined} />}
                {failed.detail && <span className={styles.cause}>{failed.detail}</span>}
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
