import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { MoreLines } from '../../ui/MoreLines';
import styles from './CmdBlock.module.css';

/** A command in two lines, 全部 N 行 when it takes more; `truncated`: agentd sent only the head of `origLen` characters, shown whole. */
export function CmdBlock({ cmd, truncated, origLen }: { cmd: string; truncated?: boolean; origLen?: number }) {
  const { t } = useTranslation('features');
  const ref = useRef<HTMLPreElement>(null);
  const [open, setOpen] = useState(false);
  // Wrapped lines the whole command takes; 0 while it fits in two.
  const [lines, setLines] = useState(0);
  const preId = useId();
  const full = open || !!truncated;

  useLayoutEffect(() => {
    const el = ref.current!;
    if (full) return;
    const measure = () => {
      if (el.scrollHeight <= el.clientHeight) return setLines(0);
      const cs = getComputedStyle(el);
      const wrapped = Math.round((el.scrollHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)) / parseFloat(cs.lineHeight));
      // More than the two lines shown; an unlaid-out box (no line height) counts the command's own lines.
      setLines(Math.max(3, Number.isFinite(wrapped) ? wrapped : cmd.split('\n').length));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [cmd, full]);

  return (
    <div data-stub="CmdBlock" className={styles.root}>
      <pre ref={ref} id={preId} className={styles.code} data-full={full || undefined} tabIndex={full ? 0 : undefined}>
        <code>{cmd}</code>
      </pre>
      {truncated ? (
        <p className={styles.trunc}>
          <Trans t={t} i18nKey="approval.cmdTruncated" values={{ length: origLen ?? '—' }} components={{ num: <span className="num" /> }} />
        </p>
      ) : (
        lines > 0 && <MoreLines total={lines} open={open} controls={preId} onToggle={() => setOpen((o) => !o)} />
      )}
    </div>
  );
}
