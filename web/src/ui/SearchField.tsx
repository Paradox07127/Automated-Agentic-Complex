import { useEffect, useImperativeHandle, useRef, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { KitGlyph } from './game/KitGlyph';
import { Icon } from './Icon';
import { Kbd } from './Kbd';
import { overlayOpen } from './overlay';
import styles from './SearchField.module.css';

export interface SearchFieldProps {
  value: string;
  label: string;
  placeholder?: string;
  inputRef?: Ref<HTMLInputElement>;
  onChange?: (v: string) => void;
  onSubmit?: (v: string) => void;
  shortcut?: string;
  maxLength?: number;
  /** capsule：游戏的搜索胶囊，高 27、无描边、浅底、正下方的影、灰放大镜；bar：页面顶栏上的搜索框（记忆页 .w-srch），高 24、70 % 白底、深灰描边、12.5 px 字；默认直角描边框 */
  look?: 'capsule' | 'bar';
}

export function SearchField({ value, label, placeholder, inputRef, onChange, onSubmit, shortcut, maxLength, look }: SearchFieldProps) {
  const { t } = useTranslation('ui');
  const own = useRef<HTMLInputElement>(null);
  useImperativeHandle(inputRef, () => own.current!);
  useEffect(() => {
    if (!shortcut) return;
    const ctrl = shortcut.startsWith('Ctrl');
    const want = shortcut.at(-1)!.toLowerCase();
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || overlayOpen() || e.altKey || e.shiftKey || e.metaKey === ctrl || e.ctrlKey !== ctrl || e.key.toLowerCase() !== want) return;
      e.preventDefault();
      own.current?.focus();
      own.current?.select();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shortcut]);

  return (
    <span className={styles.field} data-stub="SearchField" data-look={look}>
      <KitGlyph name="wiki_magnifying_glass" size={14} plain={<Icon name="search" size={14} />} />
      <input
        ref={own}
        className={styles.input}
        value={value}
        placeholder={placeholder}
        title={value === '' ? placeholder : undefined}
        maxLength={maxLength}
        aria-label={label}
        onChange={(e) => onChange?.(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && value) {
            // Handled: an overlay around the box closes on the next Esc, not this one.
            e.preventDefault();
            onChange?.('');
          } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) onSubmit?.(value);
        }}
      />
      {shortcut && (
        <span className={styles.keys} aria-hidden="true">
          <Kbd>{shortcut}</Kbd>
        </span>
      )}
      {value && (
        <button type="button" className={styles.clear} aria-label={t('searchField.clear')} title={t('searchField.clear')} onClick={() => {
            onChange?.('');
            // The key unmounts as it clears; focus would fall out of an overlay's Tab trap.
            own.current?.focus();
          }}
        >
          <Icon name="close" size={12} />
        </button>
      )}
    </span>
  );
}
