import { useId, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { OverlayPortal, useOverlayFocus } from '../Dialog';
import { useKeepFocus } from '../focus';
import { useExitFade } from '../overlay';
import { RoundKey } from './RoundKey';
import styles from './Pop.module.css';

/** 标题带弹窗 */
export interface PopProps {
  open: boolean;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
  onClose?: () => void;
  keepOnScrim?: boolean;
  width?: 380 | 400 | 540 | 'wide';
}

export function Pop(props: PopProps) {
  return props.open ? (
    <OverlayPortal>
      <PopBody {...props} />
    </OverlayPortal>
  ) : null;
}

function PopBody({ title, children, actions, onClose, keepOnScrim, width = 380 }: PopProps) {
  const { t } = useTranslation();
  const scrim = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const titleId = useId();
  const trap = useOverlayFocus(panel, onClose);
  useKeepFocus(panel);
  useExitFade(scrim);
  return (
    <div
      ref={scrim}
      className={styles.scrim}
      data-stub="Pop"
      onMouseDown={(e) => {
        if (!keepOnScrim && e.target === e.currentTarget) onClose?.();
      }}
    >
      {/* The body is light grey in both themes, so its content reads light-theme tokens. */}
      <section
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-theme="light"
        data-width={width}
        data-actions={actions ? '' : undefined}
        className={styles.pop}
        onKeyDown={trap}
      >
        <header className={styles.head} data-part="head">
          <h2 id={titleId} className={styles.title}>
            {title}
          </h2>
        </header>
        {children && (
          <div className={styles.body} data-part="body">
            {children}
          </div>
        )}
        {actions && (
          <footer className={styles.acts} data-part="foot">
            {actions}
          </footer>
        )}
        <span className={styles.close} data-part="head">
          <RoundKey kind="close" size={32} label={t('actions.close')} onClick={() => onClose?.()} />
        </span>
      </section>
    </div>
  );
}
