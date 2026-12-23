import { useState, type CSSProperties, type ReactNode } from 'react';
import { ExpandRow, InTable } from './ExpandRow';
import styles from './GameTable.module.css';

/** 统计表（游戏 fachub 数据面板） */
export interface GameTableProps {
  label: string;
  /** 列：名称和 CSS 宽度（`56px`、`minmax(0,1fr)`）；opt 的列在窗口窄于 1100 时收起 */
  columns: GameTableColumn[];
  rows: GameTableRow[];
  selected?: string | null;
  onSelect?: (id: string) => void;
  expanded?: readonly string[];
  onExpandedChange?: (ids: string[]) => void;
}

export interface GameTableColumn {
  key: string;
  label: string;
  width: string;
  opt?: boolean;
}

export interface GameTableRow {
  id: string;
  cells: Record<string, ReactNode>;
  body?: ReactNode;
  end?: ReactNode;
  tone?: 'fail' | 'run';
}

export function GameTable({ label, columns, rows, selected, onSelect, expanded, onExpandedChange }: GameTableProps) {
  const [inner, setInner] = useState(() => new Set<string>());
  const open = expanded ? new Set(expanded) : inner;
  const grid = {
    '--gt-wide': columns.map((c) => c.width).join(' '),
    '--gt-narrow': columns.filter((c) => !c.opt).map((c) => c.width).join(' '),
    '--gt-end': 'auto',
  } as CSSProperties;
  const toggle = (id: string, next: boolean) => {
    const n = new Set(open);
    if (next) n.add(id);
    else n.delete(id);
    if (!expanded) setInner(n);
    onExpandedChange?.([...n]);
  };
  return (
    <div className={styles.table} data-stub="GameTable" role="group" aria-label={label} style={grid}>
      <div className={styles.head}>
        <span />
        {columns.map((c) => (
          <span key={c.key} data-opt={c.opt || undefined}>
            {c.label}
          </span>
        ))}
        <span />
      </div>
      <InTable.Provider value={true}>
        {rows.map((r) => (
          <ExpandRow
            key={r.id}
            open={open.has(r.id)}
            onToggle={(next) => toggle(r.id, next)}
            onActivate={onSelect && (() => onSelect(r.id))}
            body={r.body}
            end={r.end}
            tone={r.tone}
            selected={selected === r.id}
          >
            {columns.map((c) => (
              <span key={c.key} data-opt={c.opt || undefined}>
                {r.cells[c.key]}
              </span>
            ))}
          </ExpandRow>
        ))}
      </InTable.Provider>
    </div>
  );
}
