import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Emote } from '../../../../protocol/ui-bridge/desktop.mts';
import { appNow } from '../../bridge/clock';
import { type RunTools, toolName, toolOf } from '../../data/runTools';
import { canRetry, failedOf } from '../../domain/replyFailure';
import { Bubble } from '../../ui/game';
import type { SendResult } from './Composer';
import type { MessageMenuProps } from './MessageMenu';
import { useRowIn } from './motion';
import { ReplyFailure } from './ReplyFailure';
import { SideMessage } from './SideMessage';
import { TextMessage } from './TextMessage';
import type { Stickers } from './useChatData';
import type { LiveReply } from './useChatFeed';
import styles from './Messages.module.css';

interface LiveTailProps extends Pick<MessageMenuProps, 'onOpenTrace'> {
  /** 引用回复 on the user's half (`user`) or her reply (`reply`) of line `r`. */
  onQuote?: (r: LiveReply, part: 'user' | 'reply', text: string) => void;
  /** Lines whose turn is not in `/turns` yet. */
  replies: LiveReply[];
  /** The tools their runs are calling. */
  tools: RunTools;
  roleName: string;
  /** Her head picture beside her live replies; without it a grey square. */
  headUrl?: string;
  /** Her stickers' pictures by name. */
  stickers?: Stickers;
  /** The emotes `options.emote` names. */
  emotes: readonly Emote[];
  frontTitle: string | null;
  /** 「已完成 · 通过」 for this conversation's latest run end, if one came by. */
  runEnd: string | null;
  onFront: () => void;
  /** Hands the text over as a task; without 派发任务与定时任务 there is none. */
  onQueue?: ((text: string) => void) | undefined;
  /** Why 派发任务 is off, else null. */
  queueOff?: string | null;
  /** Sends a failed line's text again as a new line. */
  onRetry: (reply: LiveReply) => Promise<SendResult>;
  /** A line of this topic is being sent: 重试 waits for it. */
  sending: boolean;
  /** The runtime entry's `mended_at`. */
  mendedAt?: number | null | undefined;
  /** 语音 is on without a voice model: the last reply, once ended, says it came as text only. */
  textOnly?: boolean;
}

/** How long she may think before the band says a slow model can take longer, in ms. */
const LONG_THINK_MS = 10_000;

/** Typing bubble before her first character: three dots in her thinking bubble, and a band under it that says so (and, from `since` + LONG_THINK_MS, that a slow model takes longer), the tool she uses, or that the network is lost. */
function Thinking({ headUrl, roleName, since, doing }: { headUrl: string | undefined; roleName: string; since: number; doing: string | null }) {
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
        <Bubble kind="think" head={headUrl} name={roleName}>
          <span className={styles.typing}>
            <i aria-hidden="true" />
            <i aria-hidden="true" />
            <i aria-hidden="true" />
          </span>
        </Bubble>
      </div>
      <p className={styles.note} role="status">
        {doing ?? t(long ? 'stream.thinkingLong' : 'stream.thinking', { name: roleName })}
      </p>
    </>
  );
}

/** The end of the stream: each such line with its live reply, then the run end (end line). */
export function LiveTail({ replies, tools, roleName, headUrl, stickers, emotes, frontTitle, runEnd, onFront, onQueue, queueOff, onRetry, sending, mendedAt, onQuote, textOnly, onOpenTrace }: LiveTailProps) {
  const { t } = useTranslation(['chat', 'common', 'domain', 'tasks']);
  // Lines whose 重试 is going ('going') or went ('sent'): each is sent again once; a retry the user called off ('kept') may be asked again.
  const [retried, setRetried] = useState<Record<string, 'going' | 'sent'>>({});
  const retry = (r: LiveReply) => {
    if (sending || retried[r.line_id]) return;
    setRetried((m) => ({ ...m, [r.line_id]: 'going' }));
    void onRetry(r).then((res) => setRetried((m) => (res === 'sent' ? { ...m, [r.line_id]: 'sent' } : Object.fromEntries(Object.entries(m).filter(([id]) => id !== r.line_id)))));
  };
  return (
    <>
      {replies.map((r, i) => {
        const text = r.text;
        const failed = !r.cancelled && (r.error || (r.failure && !r.final)) ? failedOf(r) : null;
        const thinking = r.note == null && !r.final && !text && !r.failure;
        const tool = r.run_id == null ? undefined : toolOf(tools, r.run_id);
        const doing = r.offline ? t('domain:reply.reconnecting') : tool ? t('tasks:board.toolRunning', { tool: toolName(tool) }) : null;
        // agentd takes a quote only of a turn in its history: one answered by a server line_id, kept when its line ends.
        const quote = (part: 'user' | 'reply') => (onQuote && r.final && !r.line_id.startsWith('local-') ? { onQuote: (q: string) => onQuote(r, part, q) } : {});
        return (
          <div key={r.key ?? r.line_id} data-live={r.line_id}>
            <TextMessage mine fresh at={r.at} text={r.said} emote={emotes.find((e) => e.id === r.options.emote)} roleName={roleName} onOpenTrace={onOpenTrace} {...quote('user')} />
            {r.note != null ? (
              r.note && <p className={styles.note}>{r.note}</p>
            ) : r.side ? (
              <SideMessage at={r.at} text={text} streaming={!r.final} roleName={roleName} headUrl={headUrl} frontTitle={frontTitle} onFront={onFront} onQueue={onQueue && (() => onQueue(r.said))} queueOff={queueOff} sticker={r.sticker ? stickers?.[r.sticker] : undefined} onOpenTrace={onOpenTrace} {...quote('reply')} />
            ) : (
              !thinking && (text || !!r.guide_actions?.length || !!r.sticker) && <TextMessage mine={false} fresh at={r.at} text={text} roleName={roleName} headUrl={headUrl} streaming={!r.final} turnId={r.line_id} textOnly={!!textOnly && i === replies.length - 1 && r.final && !r.error && !r.cancelled && text.trim() !== ''} guideActions={r.guide_actions} sticker={r.sticker ? stickers?.[r.sticker] : undefined} onOpenTrace={onOpenTrace} {...quote('reply')} />
            )}
            {thinking && <Thinking headUrl={headUrl} roleName={roleName} since={r.at} doing={doing} />}
            {!thinking && !r.final && doing && <p className={styles.note} role="status">{doing}</p>}
            {r.cancelled && <p className={styles.note}>■ {t('common:status.canceled')}</p>}
            {r.final && !r.cancelled && !r.error && !r.asking && r.note == null && !text.trim() && !r.guide_actions?.length && !r.sticker && <p className={styles.note}>■ {t('domain:reply.empty')}</p>}
            {failed && (
              <p className={styles.note}>
                <ReplyFailure
                  reason={failed.reason}
                  code={failed.code}
                  detail={failed.detail}
                  helps={canRetry(failed.code, r.at, mendedAt)}
                  retry={retried[r.line_id] === 'sent' ? undefined : () => retry(r)}
                  busy={sending || retried[r.line_id] === 'going'}
                />
              </p>
            )}
            {r.unsaved && <p className={styles.note} role="status">{t('domain:reply.unsaved')}</p>}
          </div>
        );
      })}
      {runEnd && (
        <p className={styles.endline}>
          <span className={styles.endText}>{runEnd}</span>
          <i className={styles.endDeco} aria-hidden="true" />
        </p>
      )}
    </>
  );
}
