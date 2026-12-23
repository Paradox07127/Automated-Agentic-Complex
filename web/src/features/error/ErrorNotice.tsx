import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { failureWords, type Failure } from '../../domain/errorText';
import { toast } from '../../shell/toast';
import { Btn, Fold } from '../../ui';
import { APP_OPS, type Outcome } from '../fix/appOps';
import type { FailureComponent } from '../../../../protocol/errors/errors.generated.ts';
import styles from './ErrorNotice.module.css';

/** 原因和下一步只取共用错误码表（protocol/errors/errors.json）；表里没有的码按 `component` 说中性的话，详情里带码。 */
export interface ErrorNoticeProps {
  /** 各层传来的失败：`code` 取自码表，`detail` 是排障用的原文 */
  failure: Failure;
  /** 码表里没有这个码时，算在哪一部分头上；不给就不点名 */
  component?: FailureComponent;
  onDark?: boolean;
  onRetry?: () => void;
  /** 所在的行已有日志键：不放「打开日志」 */
  noLogs?: boolean;
}

export function ErrorNotice({ failure, component, onDark, onRetry, noLogs }: ErrorNoticeProps) {
  const { t } = useTranslation(['domain', 'common']);
  const [copy, setCopy] = useState<'idle' | 'busy' | Outcome>('idle');
  const w = failureWords(failure, component);
  // The table's next step says when the log is where to look; a code it lacks always points there.
  const logs = w.logs && !noLogs;
  const copyDiag = () => {
    setCopy('busy');
    void APP_OPS['app.action copy_diagnostics']().then(setCopy);
  };
  return (
    <div className={styles.inline} data-stub="ErrorNotice" data-code={failure.code || undefined} data-theme={onDark ? 'dark' : undefined}>
      <span className={styles.reason}>
        <span aria-hidden="true">{w.severity === 'warning' ? '▲ ' : '■ '}</span>
        {w.reason}
      </span>
      {w.next && (
        <span className={styles.next} data-part="next">
          {w.next}
        </span>
      )}
      {(onRetry || logs) && (
        <span className={styles.acts}>
          {onRetry && (
            <Btn size="sm" variant="text" icon="refresh" onClick={onRetry}>
              {t('common:actions.retry')}
            </Btn>
          )}
          {logs && (
            <Btn size="sm" variant="text" icon="file" onClick={() => void APP_OPS['app.action reveal_logs']().then(({ message, ...opts }) => toast(message, opts))}>
              {t('errorNotice.openLogs')}
            </Btn>
          )}
        </span>
      )}
      <Fold label={t('common:actions.details')}>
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
          {typeof copy === 'object' && <small role="status">{copy.message}</small>}
        </span>
      </Fold>
    </div>
  );
}
