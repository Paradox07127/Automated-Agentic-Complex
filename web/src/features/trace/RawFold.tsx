import { useMemo, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { intlLocale } from '../../i18n';
import { Menu, type MenuItem } from '../../ui';
import { Fold } from '../../ui/Fold';
import { CodeBlock } from './CodeBlock';
import styles from './RawFold.module.css';

/** 原始报告三段式：① 摘要 ≤3 行 → ② 图或表 → ③ 原文折叠（行数、字数），默认收起，用 CodeBlock（行号、换行、复制、全部 N 行）。 */
export interface RawFoldProps {
  /** 摘要：结论、计数、最慢或失败的地方；超过 3 行只显示前 3 行；不给就只有原文折叠 */
  summary?: string[];
  /** 图或表 */
  children?: ReactNode;
  /** 原文 */
  raw?: string;
  /** 原文折叠行的名称，默认「原文」 */
  rawLabel?: string;
  /** 原文默认展开，默认 false */
  defaultOpen?: boolean;
  /** 原文的其他操作（在 Finder 中显示等），收进 ⋯ */
  actions?: MenuItem[];
  /** 复制原文；不给就写系统剪贴板 */
  onCopy?: (raw: string) => void;
}

export function RawFold({ summary, children, raw, rawLabel: givenLabel, defaultOpen = false, actions, onCopy }: RawFoldProps) {
  const { t } = useTranslation('features');
  const rawLabel = givenLabel ?? t('trace.raw');
  const [lines, chars] = useMemo(() => (raw == null ? [0, 0] : [raw.replace(/\n$/, '').split('\n').length, raw.replace(/\n/g, '').length]), [raw]);
  return (
    <section data-stub="RawFold" data-selectable="" className={styles.root} aria-label={rawLabel}>
      {summary && summary.length > 0 && (
        <ul className={styles.summary} data-summary="">
          {summary.slice(0, 3).map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
      )}
      {children != null && <div className={styles.slot}>{children}</div>}
      {raw != null && (
        <Fold
          label={rawLabel}
          defaultOpen={defaultOpen}
          summary={
            <>
              <Trans t={t} i18nKey="trace.lines" count={lines} values={{ n: lines }} components={{ num: <span className="num" /> }} /> │{' '}
              <Trans t={t} i18nKey="trace.chars" count={chars} values={{ n: chars.toLocaleString(intlLocale()) }} components={{ num: <span className="num" /> }} />
            </>
          }
          right={actions && actions.length > 0 ? <Menu label={t('shared.moreActions')} icon="more" items={actions} align="right" /> : undefined}
        >
          <CodeBlock code={raw} label={rawLabel} onCopy={onCopy} />
        </Fold>
      )}
    </section>
  );
}
