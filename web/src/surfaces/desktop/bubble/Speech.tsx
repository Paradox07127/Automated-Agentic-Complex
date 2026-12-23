import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { messageBlocks } from '../../../features/message';
import type { NavTarget } from '../../../shell/nav';
import { Btn } from '../../../ui/Btn';
import { failOf, isLive, type Bar } from '../comm/commReducer';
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

/** What follows her line: that the network is lost, why it failed, 重试 or its next step through `go`, and 查看详情, or that it was cut off. */
function LineEnd({ bar, go, retry, onRead }: { bar: Bar; go: (to: NavTarget) => void; retry: (() => void) | undefined; onRead: (() => void) | undefined }) {
  const { t } = useTranslation(['surfaces', 'common', 'domain', 'plugins']);
  const fail = bar.phase === 'error' ? failOf(bar) : null;
  const next = retry ? null : fail?.next;
  return (
    <>
      {fail && <p className={styles.err} data-why="">{fail.reason}</p>}
      {fail && (next || retry || onRead) && (
        <span className={styles.acts}>
          {next && <Btn variant="ghost" size="sm" onClick={() => go(next.to)}>{next.label}</Btn>}
          {retry && <Btn variant="ghost" size="sm" onClick={retry}>{t('common:actions.retry')}</Btn>}
          {onRead && <Btn variant="text" size="sm" onClick={onRead}>{t('common:actions.viewDetails')}</Btn>}
        </span>
      )}
      {bar.offline && isLive(bar) && <p className={styles.note}>{t('domain:reply.reconnecting')}</p>}
      {bar.phase === 'interrupted' && <p className={styles.note}>{t('bubble.interrupted')}</p>}
    </>
  );
}

/**
 * Her line as radio chatter, five lines at most but in the talk window. Streaming, the view follows the newest words; once
 * finished it stays at the end, scrolls, and `onOpen` shows it whole.
 * An error says why, with 重试 or its next step through `go` and, through `onRead`, 查看详情.
 */
export function Speech({ bar, onOpen, go, retry, onRead }: { bar: Bar; onOpen?: () => void; go: (to: NavTarget) => void; retry: (() => void) | undefined; onRead?: () => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const body = useRef<HTMLDivElement>(null);
  const [clamped, setClamped] = useState(false);
  const streamed = useRef(false);
  const live = isLive(bar);
  useLayoutEffect(() => {
    const el = body.current!;
    // The pass that ends a stream still scrolls to its end.
    if (bar.phase === 'streaming' || streamed.current) el.scrollTop = el.scrollHeight;
    streamed.current = bar.phase === 'streaming';
    const measure = () => setClamped(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [bar.id, bar.phase, bar.text]);

  return (
    <div className={styles.main} data-kind="speech" data-phase={bar.phase} role="status" aria-live="polite">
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
      <LineEnd bar={bar} go={go} retry={retry} onRead={onRead} />
      {onOpen && clamped && !live && (
        <button type="button" className={styles.more} data-region="" onClick={onOpen}>
          {t('bubble.expand')}
        </button>
      )}
    </div>
  );
}
