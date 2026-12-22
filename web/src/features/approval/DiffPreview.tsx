import { useId, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { MoreLines } from '../../ui/MoreLines';
import styles from './DiffPreview.module.css';

/** 内容预览：Edit / Write 类审批的 content_preview，即写入的新内容；先显示前 6 行，长的给「全部 N 行」。后台截断过的只收到前一段，写明原长。 */
export interface DiffPreviewProps {
  /** 写入的新内容（Write 的全文、Edit 的新字符串） */
  preview: string;
  /** 后台截断过，preview 只是前一段 */
  truncated?: boolean;
  /** 截断前的字符数 */
  origLen?: number;
  /** 默认显示全部行 */
  defaultOpen?: boolean;
}

/** Lines shown before 全部 N 行. */
const PREVIEW = 6;

/** The preview's lines, without the empty one after a trailing newline. */
function linesOf(preview: string): string[] {
  const lines = preview.split('\n');
  return lines.at(-1) === '' ? lines.slice(0, -1) : lines;
}

export function DiffPreview({ preview, truncated, origLen, defaultOpen = false }: DiffPreviewProps) {
  const { t } = useTranslation('features');
  const [open, setOpen] = useState(defaultOpen);
  const diffId = useId();
  const lines = linesOf(preview);
  const all = open || lines.length <= PREVIEW;
  return (
    <div data-stub="DiffPreview" className={styles.root}>
      <span className={styles.head}>{t('approval.diff.content')}</span>
      <div className={styles.box}>
        <pre id={diffId} className={styles.diff} data-selectable="">
          {(all ? lines : lines.slice(0, PREVIEW)).map((l, i) => (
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
