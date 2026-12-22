import { Component, useState, type ErrorInfo, type ReactNode } from 'react';
import { useRouter, type ErrorComponentProps } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../bridge';
import { FixActions } from '../features/fix';
import i18next from '../i18n';
import { Btn, ErrBar, Fold } from '../ui';
import { toast } from './toast';
import styles from './ErrorPage.module.css';

/** `message\nstack` of whatever a page threw. */
export function errorText(error: unknown): string {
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

/** Around the whole main window: what no page's own error boundary caught folds to one Chinese line with 重试 and 复制错误;
 *  the original text stays folded. */
export class RootErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean; error: unknown; copied: boolean; copyFailed: boolean }> {
  state = { failed: false, error: undefined as unknown, copied: false, copyFailed: false };

  static getDerivedStateFromError(error: unknown) {
    return { failed: true, error, copied: false, copyFailed: false };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    reportPageException(error, info.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    const text = errorText(this.state.error);
    const copy = async () => {
      try {
        await getBridge().clipboard.writeText(text);
        this.setState({ copied: true, copyFailed: false });
      } catch {
        // The window's only toast host went down with the tree this fallback replaces.
        this.setState({ copied: false, copyFailed: true });
      }
    };
    return (
      <section className={styles.root}>
        <ErrBar
          message={i18next.t('shell:errorPage.window')}
          detail={this.state.copyFailed ? i18next.t('features:fix.copyUnsupported') : undefined}
          onRetry={() => this.setState({ failed: false })}
          extra={
            <Btn size="sm" variant="ghost" icon="copy" onClick={() => void copy()}>
              {this.state.copied ? i18next.t('shell:errorPage.copied') : i18next.t('shell:errorPage.copy')}
            </Btn>
          }
        />
        <Fold label={i18next.t('common:actions.details')}>
          <pre className={styles.raw} data-selectable="">
            {text}
          </pre>
        </Fold>
      </section>
    );
  }
}

/** A page's render error, inside the content area: one Chinese line, 重试 and 复制错误; the original text stays folded. */
export function ErrorPage({ error, reset }: ErrorComponentProps) {
  const { t } = useTranslation(['shell', 'common']);
  const router = useRouter();
  const [copied, setCopied] = useState(false);
  const text = errorText(error);
  const copy = async () => {
    try {
      await getBridge().clipboard.writeText(text);
      setCopied(true);
    } catch {
      toast(i18next.t('features:fix.copyUnsupported'), { severity: 'warning' });
    }
  };
  return (
    <section className={styles.root}>
      <ErrBar
        message={t('errorPage.page')}
        onRetry={() => {
          reset();
          void router.invalidate();
        }}
        extra={
          <>
            <Btn size="sm" variant="ghost" icon="copy" onClick={() => void copy()}>
              {copied ? t('errorPage.copied') : t('errorPage.copy')}
            </Btn>
            <FixActions code="page_exception" />
          </>
        }
      />
      <Fold label={t('common:actions.details')}>
        <pre className={styles.raw} data-selectable="">
          {text}
        </pre>
      </Fold>
    </section>
  );
}
