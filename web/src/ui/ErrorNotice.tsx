import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FailureComponent } from '../../../protocol/errors/errors.generated.ts';
import { getBridge } from '../bridge';
import { failureWords, type Failure } from '../domain/errorText';
import i18next from '../i18n';
import { Btn } from './Btn';
import { ErrBar } from './ErrBar';
import { Fold } from './Fold';
import styles from './ErrorNotice.module.css';

/**
 * 出错说明：一句原因、下一步（能点的做成按钮：重试、重新导入、打开日志）、折叠的「详情」（代码和原文）与「复制诊断信息」。
 * 原因和下一步只取共用错误码表（protocol/errors/errors.json）；表里没有的码按 `component` 说中性的话，详情里带码。
 */
export interface ErrorNoticeProps {
  /** 各层传来的失败：`code` 取自码表，`detail` 是排障用的原文 */
  failure: Failure;
  /** 码表里没有这个码时，算在哪一部分头上；不给就不点名 */
  component?: FailureComponent;
  /** 原因前的一句，例如「切换至 X 未完成」 */
  title?: string;
  /** 行内形态：没有底板，放进列表行或名牌里 */
  inline?: boolean;
  /** 行内形态放在深色底上 */
  onDark?: boolean;
  /** 重试 */
  onRetry?: () => void;
  /** 重新导入角色包 */
  onReimport?: () => void;
  /** 打开日志；不给时打开日志目录，null 不放这个键（所在的行已有日志键） */
  onLogs?: (() => void) | null;
}

type Copy = 'idle' | 'busy' | 'done' | 'failed';

export function ErrorNotice({ failure, component, title, inline = false, onDark = false, onRetry, onReimport, onLogs }: ErrorNoticeProps) {
  const { t } = useTranslation(['domain', 'common']);
  const [copy, setCopy] = useState<Copy>('idle');
  const w = failureWords(failure, component);
  const reason = title ? t('errorNotice.titled', { title, reason: w.reason }) : w.reason;
  // The table's next step says when the log is where to look; a code it lacks always points there.
  const logs = onLogs === null || !w.logs ? null : (onLogs ?? (() => void getBridge().app.action('reveal_logs').catch(() => {})));
  const copyDiag = () => {
    setCopy('busy');
    getBridge()
      .app.action('copy_diagnostics')
      .then(
        () => setCopy('done'),
        () => setCopy('failed'),
      );
  };
  const variant = inline ? 'text' : 'ghost';
  const actions = (onRetry || onReimport || logs) && (
    <>
      {onRetry && (
        <Btn size="sm" variant={inline ? 'text' : 'secondary'} icon="refresh" onClick={onRetry}>
          {t('common:actions.retry')}
        </Btn>
      )}
      {onReimport && (
        <Btn size="sm" variant={variant} icon="upload" onClick={onReimport}>
          {t('errorNotice.reimport')}
        </Btn>
      )}
      {logs && (
        <Btn size="sm" variant={variant} icon="file" onClick={logs}>
          {t('errorNotice.openLogs')}
        </Btn>
      )}
    </>
  );
  const details = (
    <Fold label={t('common:actions.details')} summary={failure.code ? t('errorNotice.codeSummary', { code: failure.code }) : undefined}>
      <dl className={styles.facts}>
        <dt>{t('errorNotice.code')}</dt>
        <dd data-part="code">{failure.code || t('errorNotice.none')}</dd>
        {failure.detail && (
          <>
            <dt>{t('errorNotice.raw')}</dt>
            <dd data-part="raw">{failure.detail}</dd>
          </>
        )}
      </dl>
      <span className={styles.copy}>
        <Btn size="sm" variant="text" icon="copy" loading={copy === 'busy'} onClick={copyDiag}>
          {t('errorNotice.copyDiagnostics')}
        </Btn>
        {copy === 'done' && <small role="status">{t('errorNotice.copied')}</small>}
        {copy === 'failed' && <small role="status">{t('errorNotice.copyFailed')}</small>}
      </span>
    </Fold>
  );
  if (!inline)
    return (
      <div className={styles.notice} data-stub="ErrorNotice" data-code={failure.code || undefined}>
        <ErrBar
          message={reason}
          tone={w.severity === 'warning' ? 'warning' : 'danger'}
          detail={
            <>
              {w.next && <span data-part="next">{w.next}</span>}
              {details}
            </>
          }
          {...(actions ? { actions } : {})}
        />
      </div>
    );
  return (
    <div className={styles.inline} data-stub="ErrorNotice" data-inline="" data-code={failure.code || undefined} data-theme={onDark ? 'dark' : undefined}>
      <span className={styles.reason}>
        <span aria-hidden="true">{w.severity === 'warning' ? '▲ ' : '■ '}</span>
        {reason}
      </span>
      {w.next && (
        <span className={styles.next} data-part="next">
          {w.next}
        </span>
      )}
      {actions && <span className={styles.acts}>{actions}</span>}
      {details}
    </div>
  );
}

export const ErrorNoticeDemos: Array<{ name: string; props: ErrorNoticeProps }> = [
  { name: 'known', props: { failure: { code: 'pack_frame_missing', detail: 'no vulkan\\frame.bin in D:\\Characters\\si' }, onRetry: () => {}, onReimport: () => {} } },
  {
    name: 'unknown',
    props: {
      failure: { code: 'bundle_mismatch', detail: 'Bundle hash does not match' },
      component: 'renderer',
      get title() {
        return i18next.t('domain:errorNotice.demoTitle');
      },
    },
  },
  { name: 'warning', props: { failure: { code: 'switching' } } },
  { name: 'inline', props: { failure: { code: 'host_exit', detail: 'error: Invalid(reason: "unexpected_keys")' }, inline: true } },
];
