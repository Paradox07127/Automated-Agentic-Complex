import { Component, useEffect, useRef, type ErrorInfo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { reportPageException } from '../../shell/pageException';
import { Btn } from '../../ui/Btn';
import { ErrBar } from '../../ui/ErrBar';
import styles from './StackErrorBoundary.module.css';

/** The crashed stack folds to one line; its rect is the only click region so 重试 can be pressed. */
function Crashed({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const line = ref.current, root = line?.parentElement;
    const panel = window.location.hash.slice(1).split('?')[0];
    // The title and collaboration windows do not have the stack bridge.
    if (!line || !root || panel === '/title' || panel === '/collab') return;
    const host = getBridge().window;
    const report = () => {
      const r = line.getBoundingClientRect();
      if (['/cmd', '/console', '/bubble', '/chip', '/dock', '/mood'].includes(panel ?? '')) {
        const { width, height } = root.getBoundingClientRect();
        if (width > 0 && height > 0) host.setContentSize({ width: Math.ceil(width), height: Math.ceil(height), failed: true });
      }
      host.setInteractiveRegions([{ x: r.left, y: r.top, width: r.width, height: r.height }]);
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);
  return (
    <div className={styles.root}>
      <div ref={ref} className={styles.line} data-region data-theme="dark">
        <ErrBar message={t('stack.crashed')} actions={<Btn size="sm" variant="secondary" icon="refresh" onClick={onRetry}>{t('common:actions.retry')}</Btn>} />
      </div>
    </div>
  );
}

/** Catches a render error of the stack surface and logs it through console.error, which the shell records. */
export class StackErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    reportPageException(error, info.componentStack, window.location.hash.slice(1).split('?')[0]);
  }

  render() {
    if (this.state.failed) return <Crashed onRetry={() => this.setState({ failed: false })} />;
    return this.props.children;
  }
}
