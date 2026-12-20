import { useId, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { OverlayPortal, useOverlayFocus } from '../Dialog';
import { useExitFade } from '../overlay';
import { CrossKey } from './CrossKey';
import { RoundKey } from './RoundKey';
import styles from './Pop.module.css';

/** 标题带弹窗：yellow 黄标题带，看几行内容再决定（导入、版本确认、细项）；dark 深标题带，只是看。浅灰正文，按钮骑在下沿、一半在窗外；黄带的关闭键骑在右上外缘，深带的是带内右端的细线 ✕。焦点圈在窗内，Esc、关闭键、点窗外都关，关闭后焦点回到打开它的控件。 */
export interface PopProps {
  /** 是否打开 */
  open: boolean;
  /** 标题 */
  title: string;
  /** 标题带：yellow（默认）或 dark */
  head?: 'yellow' | 'dark';
  /** 正文，过长时在正文区滚动 */
  children?: ReactNode;
  /** 骑在下沿的按钮，次要在前、主操作在后 */
  actions?: ReactNode;
  /** Esc、关闭键或点窗外 */
  onClose?: () => void;
  /** 点窗外不关闭，只留 Esc 和关闭键 */
  keepOnScrim?: boolean;
  /** 宽，默认 380；窄窗口里不超过窗口 */
  width?: 340 | 380 | 400 | 540;
}

export function Pop(props: PopProps) {
  return props.open ? (
    <OverlayPortal>
      <PopBody {...props} />
    </OverlayPortal>
  ) : null;
}

function PopBody({ title, head = 'yellow', children, actions, onClose, keepOnScrim, width = 380 }: PopProps) {
  const { t } = useTranslation();
  const scrim = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const titleId = useId();
  const trap = useOverlayFocus(panel, onClose);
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
        data-head={head}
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
        {head === 'dark' ? (
          <span className={styles.cross} data-part="head">
            <CrossKey label={t('actions.close')} onClick={() => onClose?.()} />
          </span>
        ) : (
          <span className={styles.close} data-part="head">
            <RoundKey kind="close" size={32} label={t('actions.close')} onClick={() => onClose?.()} />
          </span>
        )}
      </section>
    </div>
  );
}
