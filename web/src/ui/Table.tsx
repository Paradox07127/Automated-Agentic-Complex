import { Children, createContext, isValidElement, useContext, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import styles from './Table.module.css';

/** 表格：粘性表头，数字列 tnum 右对齐；↑↓ 选行，↵ 打开，行尾固定 ⋯ 插槽。 */
export interface TableProps {
  /** 读屏名称 */
  label: string;
  /** 表头，放一个 TableHead */
  head: ReactNode;
  /** 各行，放 TableRow */
  children: ReactNode;
  /** 选中行的 id */
  selected?: string | null;
  /** 点击或 ↑↓ 选中一行 */
  onSelect?: (id: string) => void;
  /** 在选中行上按 ↵ */
  onOpen?: (id: string) => void;
  /** 表格自己滚动时的最大高度（px）；不给时随外层容器滚动，表头粘在外层顶部 */
  maxHeight?: number | string;
}

/** 表头行：放 head 的 TableCell；行尾有 ⋯ 列时给 menu。 */
export interface TableHeadProps {
  children: ReactNode;
  /** 为行尾 ⋯ 留一列 */
  menu?: boolean;
}

/** 一行；id 用于选中和打开。 */
export interface TableRowProps {
  id: string;
  children: ReactNode;
  /** 行尾 ⋯ 插槽，通常是一个打开菜单的 IconBtn */
  menu?: ReactNode;
}

/** 单元格：head 时是列标题，num 时用 tnum 右对齐，mono 时用等宽字。 */
export interface TableCellProps {
  children?: ReactNode;
  head?: boolean;
  num?: boolean;
  mono?: boolean;
}

interface RowState {
  selectable: boolean;
  selected: string | null;
  /** The row Tab lands on: the selected one, else the first. */
  tabStop: string | null;
  select: (id: string) => void;
}

const RowCtx = createContext<RowState>({ selectable: false, selected: null, tabStop: null, select: () => undefined });

export function Table({ label, head, children, selected = null, onSelect, onOpen, maxHeight }: TableProps) {
  // A table given neither has no selection to show (a read-only list): no row reads as selected.
  const selectable = onSelect !== undefined || selected != null;
  const select = (id: string) => onSelect?.(id);
  const ids = Children.toArray(children).flatMap((c) => (isValidElement<{ id?: string }>(c) && c.props.id != null ? [c.props.id] : []));
  // A selection none of these rows has (a sibling table's) must not take the Tab stop from them.
  const tabStop = selected != null && ids.includes(selected) ? selected : (ids[0] ?? null);

  const onKeyDown = (e: KeyboardEvent<HTMLTableSectionElement>) => {
    const row = e.target instanceof HTMLTableRowElement ? e.target : null;
    if (!row?.dataset.rowId) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      onOpen?.(row.dataset.rowId);
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const rows = Array.from(e.currentTarget.querySelectorAll<HTMLTableRowElement>('tr[data-row-id]'));
    const next = rows[rows.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)];
    if (!next?.dataset.rowId) return;
    next.focus();
    select(next.dataset.rowId);
  };

  return (
    <div className={styles.wrap} data-stub="Table" data-scroll={maxHeight ? '' : undefined} style={maxHeight ? { maxHeight } : undefined}>
      <RowCtx.Provider value={{ selectable, selected, tabStop, select }}>
        <table className={styles.table} role="grid" aria-label={label}>
          {head}
          <tbody onKeyDown={onKeyDown}>{children}</tbody>
        </table>
      </RowCtx.Provider>
    </div>
  );
}

export function TableHead({ children, menu }: TableHeadProps) {
  const { t } = useTranslation('ui');
  return (
    <thead>
      <tr>
        {children}
        {menu && <th className={styles.menu} aria-label={t('table.actions')} />}
      </tr>
    </thead>
  );
}

export function TableRow({ id, children, menu }: TableRowProps) {
  const { selectable, selected, tabStop, select } = useContext(RowCtx);
  return (
    <tr
      className={styles.row}
      data-row-id={id}
      aria-selected={selectable ? selected === id : undefined}
      tabIndex={tabStop === id ? 0 : -1}
      onClick={() => select(id)}
    >
      {children}
      {menu !== undefined && <td className={styles.menu}>{menu}</td>}
    </tr>
  );
}

export function TableCell({ children, head, num, mono }: TableCellProps) {
  const Tag = head ? 'th' : 'td';
  return (
    <Tag className={styles.cell} scope={head ? 'col' : undefined} data-num={num || undefined} data-mono={mono || undefined}>
      {children}
    </Tag>
  );
}
