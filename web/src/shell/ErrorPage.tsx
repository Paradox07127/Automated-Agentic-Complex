import { Component, useState, type ErrorInfo, type ReactNode } from 'react';
import { useRouter, type ErrorComponentProps } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../bridge';
import { FixActions } from '../features/fix';
import i18next from '../i18n';
import { Btn, Fold, Icon, PageEmpty } from '../ui';
import { toast } from './toast';
import styles from './ErrorPage.module.css';

/** `message\nstack` of whatever a page threw. */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.stack?.includes(error.message) ? error.stack : `${error.message}\n${error.stack ?? ''}`;
  return String(error);
}

/** Logs a page's exception for the shell, which writes it to ui.log and as a `page_exception` record to error.jsonl:
 *  `page_exception: [<route>: ]<Type: message>`, then the component stack's first frame, then the error's stack. */
export function reportPageException(error: unknown, componentStack: string | null | undefined, route?: string): void {
  const head = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const frame = (componentStack ?? '').split('\n').map((l) => l.trim()).find((l) => l !== '') ?? '';
  const stack = error instanceof Error ? (error.stack ?? '') : '';
  console.error(`page_exception: ${route ? `${route}: ` : ''}${head.split('\n')[0]}\n${frame}\n${stack}`);
}

/** A failure in the middle of the page with 重试 and 复制错误; the original text stays folded. The packaged app checks read data-page-fault. */
function ErrorView({ error, message, onRetry, extra, onCopyFailed }: { error: unknown; message: string; onRetry: () => void; extra?: ReactNode; onCopyFailed?: (why: string) => void }) {
  const [copy, setCopy] = useState<'copied' | 'failed' | null>(null);
  const text = errorText(error);
  const unsupported = i18next.t('features:fix.copyUnsupported');
  const run = () =>
    getBridge().clipboard.writeText(text).then(
      () => setCopy('copied'),
      () => (onCopyFailed ? onCopyFailed(unsupported) : setCopy('failed')),
    );
  return (
    <section className={styles.root} data-page-fault="error">
      <div role="alert">
        <PageEmpty mark={<Icon name="warn" />} title={message} desc={copy === 'failed' ? unsupported : undefined}>
          <span className={styles.keys}>
            <Btn variant="primary" onClick={onRetry}>
              {i18next.t('common:actions.retry')}
            </Btn>
            <Btn variant="secondary" onClick={() => void run()}>
              {i18next.t(copy === 'copied' ? 'shell:errorPage.copied' : 'shell:errorPage.copy')}
            </Btn>
            {extra}
          </span>
        </PageEmpty>
      </div>
      <Fold label={i18next.t('common:actions.details')}>
        <pre className={styles.raw} data-selectable="">
          {text}
        </pre>
      </Fold>
    </section>
  );
}

/** Around the whole main window: what no page's own error boundary caught. The window's toast host went down with the tree this
 *  replaces, so a failed copy says so in place. */
export class RootErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean; error: unknown }> {
  state = { failed: false, error: undefined as unknown };

  static getDerivedStateFromError(error: unknown) {
    return { failed: true, error };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    reportPageException(error, info.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <ErrorView error={this.state.error} message={i18next.t('shell:errorPage.window')} onRetry={() => this.setState({ failed: false })} />;
  }
}

/** A page's render error, inside the content area. */
export function ErrorPage({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const { t } = useTranslation(['shell', 'common']);
  return (
    <ErrorView
      error={error}
      message={t('shell:errorPage.page')}
      onRetry={() => {
        reset();
        void router.invalidate();
      }}
      extra={<FixActions code="page_exception" />}
      onCopyFailed={(why) => toast(why, { severity: 'danger' })}
    />
  );
}
