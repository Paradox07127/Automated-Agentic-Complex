import { useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { toast } from '../../shell/toast';
import { Btn, IconBtn, reasonOf } from '../../ui';
import { MoreLines } from '../../ui/MoreLines';
import styles from './CodeBlock.module.css';

/** A copy key: `copied` for 1.6 s after a copy, and a write the clipboard refused says why in a toast; `onCopy` replaces the write and says the outcome itself, so `copied` stays off. */
export function useCopy(text: string, onCopy?: (text: string) => void) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = () => {
    if (onCopy) return onCopy(text);
    getBridge().clipboard.writeText(text).then(
      () => setCopied(true),
      (e: unknown) => toast(reasonOf(e), { severity: 'warning' }),
    );
  };
  return { copied, copy };
}

/** 代码块：行号、换行开关、复制；超过 preview 行先显示前 preview 行，加「全部 N 行」。 */
export interface CodeBlockProps {
  /** 原文 */
  code: string;
  /** 收起时显示的行数，默认 20 */
  preview?: number;
  /** 默认自动换行，默认 true */
  wrap?: boolean;
  /** 读屏名称，例如文件名 */
  label?: string;
  /** 复制并自己告知结果；不给就写系统剪贴板 */
  onCopy?: (code: string) => void;
}

export function CodeBlock({ code, preview = 20, wrap: wrapInit = true, label, onCopy }: CodeBlockProps) {
  const { t } = useTranslation(['features', 'common']);
  const [all, setAll] = useState(false);
  const [wrap, setWrap] = useState(wrapInit);
  const { copied, copy } = useCopy(code, onCopy);
  const preId = useId();
  const lines = useMemo(() => code.replace(/\n$/, '').split('\n'), [code]);
  const cut = !all && lines.length > preview;
  const shown = cut ? lines.slice(0, preview) : lines;

  return (
    <div data-stub="CodeBlock" data-selectable="" className={styles.root} data-wrap={wrap || undefined} role="group" aria-label={label ?? t('trace.raw')}>
      <div className={styles.tools}>
        <Btn variant="text" size="sm" pressed={wrap} onClick={() => setWrap((w) => !w)}>
          {t('trace.wrap')}
        </Btn>
        <IconBtn icon={copied ? 'check' : 'copy'} label={copied ? t('trace.copied') : t('common:actions.copy')} size="sm" onClick={copy} />
      </div>
      <pre id={preId} className={styles.pre}>
        {shown.map((l, i) => (
          <span key={i} className={styles.line} data-line="">
            <span className={styles.ln} data-ln="" aria-hidden="true">
              {i + 1}
            </span>
            <code className={styles.code}>{l || ' '}</code>
          </span>
        ))}
      </pre>
      {lines.length > preview && <MoreLines total={lines.length} open={all} controls={preId} onToggle={() => setAll((a) => !a)} />}
    </div>
  );
}
