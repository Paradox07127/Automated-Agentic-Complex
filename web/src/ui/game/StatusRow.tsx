import { isValidElement, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n';
import { stateVisual } from '../../domain/status';
import { StatusLamp, type StatusLampProps } from './StatusLamp';
import { placeAt, type Box } from './WatchKey';
import styles from './StatusRow.module.css';

/** 组件状态行的一格 */
interface StatusRowItem {
  name: string;
  state: ReactNode;
  failed?: boolean;
  /** 给了这一格就是按钮，点了去它的页面 */
  onClick?: () => void;
}

/** 组件状态行 */
export interface StatusRowProps {
  items: readonly StatusRowItem[];
  /** 在舞台上的位置和大小；不给时随排版铺开 */
  box?: Box;
}

/** The word of a lamp whose tone is ok, which the cell keeps out of view; undefined for any other state. */
function okWord(state: ReactNode): string | undefined {
  if (!isValidElement<StatusLampProps>(state) || state.type !== StatusLamp) return undefined;
  const v = stateVisual(state.props.state);
  return v.tone === 'ok' ? (state.props.label ?? v.label) : undefined;
}

export function StatusRow({ items, box }: StatusRowProps) {
  const { t } = useTranslation('game');
  return (
    <div className={styles.status} {...(box && placeAt(box))} role="group" aria-label={t('statusRow.label')} data-stub="StatusRow">
      {items.map((it) => {
        const tip = okWord(it.state);
        const cell = { className: styles.item, 'data-failed': it.failed || undefined, 'data-quiet': tip !== undefined || undefined, title: tip };
        return it.onClick ? (
          <button key={it.name} type="button" {...cell} onClick={it.onClick}>
            <b>{it.name}</b>
            {it.state}
          </button>
        ) : (
          <span key={it.name} {...cell}>
            <b>{it.name}</b>
            {it.state}
          </span>
        );
      })}
    </div>
  );
}
