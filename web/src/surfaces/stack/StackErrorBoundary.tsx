import { Component, useEffect, useRef, type ErrorInfo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { ErrBar } from '../../ui/ErrBar';
import styles from './StackErrorBoundary.module.css';

/** The crashed stack folds to one line; its rect is the only click region so 重试 can be pressed. */
function Crashed({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    getBridge().window.setInteractiveRegions([{ x: r.left, y: r.top, width: r.width, height: r.height }]);
  }, []);
  return (
    <div className={styles.root}>
      <div ref={ref} className={styles.line} data-region>
        <ErrBar message={t('stack.crashed')} onRetry={onRetry} />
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
    const text = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
    console.error(`stack failed: ${text}`, info.componentStack ?? '');
  }

  render() {
    if (this.state.failed) return <Crashed onRetry={() => this.setState({ failed: false })} />;
    return this.props.children;
  }
}
