import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { messageBlocks } from '../../../pages/chat/MessageText';
import type { NavTarget } from '../../../shell/nav';
import { Btn } from '../../../ui/Btn';
import { failOf, type Bar } from '../comm/commReducer';
import styles from './Bubble.module.css';

/** Her line's words, or 思考中 for the screen reader while she thinks; the squares while she thinks or streams. */
export function LineText({ bar }: { bar: Bar }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  return (
    <>
      {bar.phase === 'thinking' ? <span className={styles.sr}>{t('common:status.thinking')}</span> : messageBlocks(bar.text, bar.phase === 'streaming', false)}
      {(bar.phase === 'thinking' || bar.phase === 'streaming') && (
        <span className={styles.dots} aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      )}
    </>
  );
}

/** What follows her line: why it failed and its next step through `go`, or that it was cut off. */
export function LineEnd({ bar, go }: { bar: Bar; go?: (to: NavTarget) => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const fail = bar.phase === 'error' ? failOf(bar) : null;
  const next = fail?.next ?? null;
  return (
    <>
      {fail && <p className={styles.err}>{fail.reason}</p>}
      {next && go && (
        <span className={styles.acts}>
          <Btn variant="ghost" size="sm" onClick={() => go(next.to)}>{next.label}</Btn>
        </span>
      )}
      {bar.phase === 'interrupted' && <p className={styles.note}>{t('bubble.interrupted')}</p>}
    </>
  );
}

/**
 * Her line as radio chatter: her name between two rules over the line, five lines at most. Streaming, the view follows the
 * newest words; once finished it stays at the end, scrolls, and opens whole in the 通讯窗.
 * An error says why, with its next step through `go`.
 */
export function Speech({ bar, name, onOpen, go }: { bar: Bar; name: string; onOpen: () => void; go?: (to: NavTarget) => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const body = useRef<HTMLDivElement>(null);
  const [clamped, setClamped] = useState(false);
  const streamed = useRef(false);
  const live = bar.phase === 'thinking' || bar.phase === 'streaming';
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) {
      setClamped(false);
      return;
    }
    // The pass that ends a stream still scrolls to its end.
    if (bar.phase === 'streaming' || streamed.current) el.scrollTop = el.scrollHeight;
    streamed.current = bar.phase === 'streaming';
    const measure = () => setClamped(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [bar.id, bar.phase, bar.text]);

  return (
    <>
      {name && <p className={styles.name}>{name}</p>}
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
        <LineEnd bar={bar} go={go} />
        {clamped && !live && (
          <button type="button" className={styles.more} data-region="" onClick={onOpen}>
            {t('bubble.expand')}
          </button>
        )}
      </div>
    </>
  );
}
