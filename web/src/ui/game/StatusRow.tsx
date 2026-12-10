import { isValidElement, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n';
import { stateVisual } from '../../domain/status';
import { StatusLamp, type StatusLampProps } from './StatusLamp';
import { placeAt, type Box } from './WatchKey';
import styles from './StatusRow.module.css';

/** 组件状态行的一格：名字在前、状态在后。 */
export interface StatusRowItem {
  /** 组件名：后台、角色、语音 */
  name: string;
  /** 状态（状态标和词）；正常的 StatusLamp 只显示灯，词进悬停提示 */
  state: ReactNode;
  /** 出错：左竖线变黄 */
  failed?: boolean;
  /** 给了这一格就是按钮，点了去它的页面 */
  onClick?: () => void;
}

/** 组件状态行：每个组件一块深色小牌，左边一道白竖线（出错时黄）。 */
export interface StatusRowProps {
  items: readonly StatusRowItem[];
  /** 在舞台上的位置和大小；不给时随排版铺开 */
  box?: Box;
  /** 读屏名称，默认「组件状态」 */
  label?: string;
}

/** The word of a lamp whose tone is ok, which the cell keeps out of view; undefined for any other state. */
function okWord(state: ReactNode): string | undefined {
  if (!isValidElement<StatusLampProps>(state) || state.type !== StatusLamp) return undefined;
  const v = stateVisual(state.props.state);
  return v.tone === 'ok' ? (state.props.label ?? v.label) : undefined;
}

export function StatusRow({ items, box, label }: StatusRowProps) {
  const { t } = useTranslation('game');
  return (
    <div className={styles.status} {...(box && placeAt(box))} role="group" aria-label={label ?? t('statusRow.label')} data-stub="StatusRow">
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
