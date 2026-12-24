import { useTranslation } from 'react-i18next';
import { stateVisual } from '../../domain/status';
import type { VisualStateKey } from '../../domain/states';
import { PowerMark } from './PowerState';
import { StatusLamp } from './StatusLamp';
import { placeAt, type Box } from './WatchKey';
import styles from './StatusRow.module.css';

/** 组件状态行的一格 */
interface StatusRowItem {
  name: string;
  tone: VisualStateKey;
  label: string;
  /** 给了这一格就是按钮，点了去它的页面 */
  onClick?: () => void;
}

/** 组件状态行 */
export interface StatusRowProps {
  items: readonly StatusRowItem[];
  /** 在舞台上的位置和大小；不给时随排版铺开 */
  box?: Box;
  /** 出错的格画插头，状态词放进提示 */
  failedAs?: 'plug';
}

export function StatusRow({ items, box, failedAs }: StatusRowProps) {
  const { t } = useTranslation('game');
  return (
    <div className={styles.status} {...(box && placeAt(box))} role="group" aria-label={t('statusRow.label')} data-stub="StatusRow">
      {items.map((it) => {
        const failed = it.tone === 'failed';
        // An ok state keeps its word out of view, in the tip.
        const tip = stateVisual(it.tone).tone === 'ok' ? it.label : undefined;
        const cell = { className: styles.item, 'data-failed': failed || undefined, 'data-quiet': tip !== undefined || undefined, title: tip };
        const body = (
          <>
            <b>{it.name}</b>
            {failed && failedAs ? <PowerMark state="unlinked" reason={it.label} /> : <StatusLamp size="sm" state={it.tone} label={it.label} />}
          </>
        );
        return it.onClick ? (
          <button key={it.name} type="button" {...cell} onClick={it.onClick}>
            {body}
          </button>
        ) : (
          <span key={it.name} {...cell}>
            {body}
          </span>
        );
      })}
    </div>
  );
}
