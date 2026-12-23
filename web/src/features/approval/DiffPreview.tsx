import { useId, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { MoreLines } from '../../ui/MoreLines';
import styles from './DiffPreview.module.css';

/** Lines shown before 全部 N 行. */
const PREVIEW = 6;

/** What an Edit or Write call writes; `truncated`: agentd sent only the head of `origLen` characters. */
export function DiffPreview({ preview, truncated, origLen }: { preview: string; truncated?: boolean; origLen?: number }) {
  const { t } = useTranslation('features');
  const [open, setOpen] = useState(false);
  const diffId = useId();
  const lines = preview.replace(/\n$/, '').split('\n');
  return (
    <div data-stub="DiffPreview" className={styles.root}>
      <span className={styles.head}>{t('approval.diff.content')}</span>
      <div className={styles.box}>
        <pre id={diffId} className={styles.diff} data-selectable="">
          {(open ? lines : lines.slice(0, PREVIEW)).map((l, i) => (
            <span key={i}>
              {l}
              {'\n'}
            </span>
          ))}
        </pre>
        {lines.length > PREVIEW && <MoreLines total={lines.length} open={open} controls={diffId} onToggle={() => setOpen((o) => !o)} />}
      </div>
      {truncated && (
        <p className={styles.trunc}>
          <Trans t={t} i18nKey="approval.contentTruncated" values={{ length: origLen ?? '—' }} components={{ num: <span className="num" /> }} />
        </p>
      )}
    </div>
  );
}
