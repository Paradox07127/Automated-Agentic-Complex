import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useCompact } from './compact';
import { Icon } from './Icon';
import { ExitFade } from './overlay';
import { placePopup } from './popup';
import { useListbox } from './useListbox';
import styles from './Select.module.css';

/** The plate reaches 4 px past the caption on each side; the list is at least as wide. */
const PLATE_OUT = 4;
const LIST_MAX = 235;

const place = (r: DOMRect, list: HTMLElement) => {
  const plate = { top: r.top, bottom: r.bottom, left: r.left - PLATE_OUT, right: r.right + PLATE_OUT };
  const minWidth = plate.right - plate.left;
  return { ...placePopup(plate, Math.max(minWidth, list.offsetWidth), list.scrollHeight, 'left', LIST_MAX), minWidth };
};

export interface SelectProps {
  value: string;
  options: Array<{ value: string; label: string; /** 悬停时的全文，默认 label */ title?: string; /** 不能选的原因 */ off?: string | undefined }>;
  label: string;
  prefix?: string;
  disabled?: boolean;
  disabledReason?: string | undefined;
  /** 宽度 px，默认填满控件列；max-content 和 dark 款默认按字宽 */
  width?: number | 'max-content';
  /** light 浅色胶囊（默认）；dark 深色小胶囊（顶栏上的图名，.mg-gname）：28 高、#2c2c2c 底、浅灰细描边、14 px 白字、小三角 */
  look?: 'light' | 'dark';
  onChange?: (value: string) => void;
  onOpen?: (open: boolean) => void;
}

export function Select({ value, options, label, prefix, disabled, disabledReason, width, look = 'light', onChange, onOpen }: SelectProps) {
  const compact = useCompact();
  // md 27 high; in an SRowCompactScope xs: 22 high, 12 px text, as wide as its words within 96–150 (.fc-dd).
  const size = compact ? 'xs' : 'md';
  const selected = options.findIndex((o) => o.value === value);
  const text = options[selected]?.label ?? value;

  const { open, root, list, layer, trigger, box, row } = useListbox({
    count: options.length,
    selected: Math.max(0, selected),
    disabled,
    place,
    choose: (i) => {
      const o = options[i];
      if (!o || o.off !== undefined) return false;
      onChange?.(o.value);
      return true;
    },
  });
  useEffect(() => void onOpen?.(open), [open]);
  const up = layer?.place.bottom !== undefined;

  return (
    <div ref={root} className={styles.drop} data-stub="Select" data-look={look} data-size={size} data-open={open || undefined} data-up={up || undefined} style={width ? { width } : undefined}>
      <button
        {...trigger}
        type="button"
        className={styles.head}
        aria-label={label}
        title={(disabled && disabledReason) || options[selected]?.title || text || prefix}
      >
        {prefix && (
          <span className={styles.prefix} aria-hidden="true">
            {prefix}
          </span>
        )}
        <span className={styles.value}>{text}</span>
        <span className={styles.tri} aria-hidden="true" />
      </button>
      {open && createPortal(
        <ul
          {...box}
          className={styles.list}
          data-theme={layer?.theme}
          data-up={up || undefined}
          aria-label={label}
        >
          {options.map((o, i) => (
            <li
              key={o.value}
              {...row(i)}
              className={styles.opt}
              aria-selected={o.value === value}
              aria-disabled={o.off !== undefined || undefined}
              title={o.off ?? o.title ?? o.label}
            >
              <span className={styles.optLabel}>{o.label}</span>
              {o.value === value && <Icon name="check" size={12} />}
            </li>
          ))}
        </ul>,
        document.body,
      )}
      {open && <ExitFade of={list} />}
    </div>
  );
}
