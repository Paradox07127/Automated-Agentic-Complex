import { Children, createContext, isValidElement, useContext, type KeyboardEvent, type ReactNode } from 'react';
import styles from './Table.module.css';

export interface TableProps {
  label: string;
  head: ReactNode;
  children: ReactNode;
  selected?: string | null;
  onSelect?: (id: string) => void;
}

export interface TableRowProps {
  id: string;
  children: ReactNode;
}

export interface TableCellProps {
  children?: ReactNode;
  head?: boolean;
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

export function Table({ label, head, children, selected = null, onSelect }: TableProps) {
  // A table given neither has no selection to show (a read-only list): no row reads as selected.
  const selectable = onSelect !== undefined || selected != null;
  const select = (id: string) => onSelect?.(id);
  const ids = Children.toArray(children).flatMap((c) => (isValidElement<{ id?: string }>(c) && c.props.id != null ? [c.props.id] : []));
  // A selection none of these rows has (a sibling table's) must not take the Tab stop from them.
  const tabStop = selected != null && ids.includes(selected) ? selected : (ids[0] ?? null);

  const onKeyDown = (e: KeyboardEvent<HTMLTableSectionElement>) => {
    const row = e.target instanceof HTMLTableRowElement ? e.target : null;
    if (!row?.dataset.rowId) return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const rows = Array.from(e.currentTarget.querySelectorAll<HTMLTableRowElement>('tr[data-row-id]'));
    const next = rows[rows.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)];
    if (!next?.dataset.rowId) return;
    next.focus();
    select(next.dataset.rowId);
  };

  return (
    <div className={styles.wrap} data-stub="Table">
      <RowCtx.Provider value={{ selectable, selected, tabStop, select }}>
        <table className={styles.table} role="grid" aria-label={label}>
          {head}
          <tbody onKeyDown={onKeyDown}>{children}</tbody>
        </table>
      </RowCtx.Provider>
    </div>
  );
}

export function TableHead({ children }: { children: ReactNode }) {
  return (
    <thead>
      <tr>{children}</tr>
    </thead>
  );
}

export function TableRow({ id, children }: TableRowProps) {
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
    </tr>
  );
}

export function TableCell({ children, head, mono }: TableCellProps) {
  const Tag = head ? 'th' : 'td';
  return (
    <Tag className={styles.cell} scope={head ? 'col' : undefined} data-mono={mono || undefined}>
      {children}
    </Tag>
  );
}
