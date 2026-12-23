import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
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
  options: Array<{ value: string; label: string; risky?: boolean; /** 不能选的原因 */ off?: string | undefined }>;
  label: string;
  prefix?: string;
  disabled?: boolean;
  /** 宽度 px，默认填满控件列；dark 款默认按字宽 */
  width?: number;
  /** light 浅色胶囊（默认）；dark 深色小胶囊（顶栏上的图名，.mg-gname）：28 高、#2c2c2c 底、浅灰细描边、14 px 白字、小三角 */
  look?: 'light' | 'dark';
  onChange?: (value: string) => void;
}

export function Select({ value, options, label, prefix, disabled, width, look = 'light', onChange }: SelectProps) {
  const { t } = useTranslation('ui');
  const compact = useCompact();
  // md 27 high; in an SRowCompactScope xs: 22 high, 12 px text, as wide as its words within 96–150 (.fc-dd).
  const size = compact ? 'xs' : 'md';
  const text = (v: string) => options.find((o) => o.value === v)?.label ?? v;

  const { open, root, list, layer, trigger, box, row } = useListbox({
    count: options.length,
    selected: Math.max(0, options.findIndex((o) => o.value === value)),
    disabled,
    place,
    choose: (i) => {
      const o = options[i];
      if (!o || o.off !== undefined) return false;
      onChange?.(o.value);
      return true;
    },
  });
  const up = layer?.place.bottom !== undefined;

  return (
    <div ref={root} className={styles.drop} data-stub="Select" data-look={look} data-size={size} data-open={open || undefined} data-up={up || undefined} style={width ? { width } : undefined}>
      <button
        {...trigger}
        type="button"
        className={styles.head}
        aria-label={label}
        title={text(value) || prefix}
      >
        {prefix && (
          <span className={styles.prefix} aria-hidden="true">
            {prefix}
          </span>
        )}
        <span className={styles.value}>{text(value)}</span>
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
              title={o.off ?? text(o.value)}
            >
              <span className={styles.optLabel}>{text(o.value)}</span>
              {o.risky && (
                <span className={styles.risk} title={t('select.risky')}>
                  ▲<span className={styles.riskText}>{t('select.risky')}</span>
                </span>
              )}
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
