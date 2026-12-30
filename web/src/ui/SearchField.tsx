import { createContext, useContext, useEffect, useImperativeHandle, useRef, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { hotkeyText, presses } from '../bridge/platformText';
import { Icon } from './Icon';
import { Kbd } from './Kbd';
import { overlayOpen } from './overlay';
import styles from './SearchField.module.css';

/** 搜索当前页's config.json name; '' where it is cleared. */
export const FindKey = createContext('command+f');

export interface SearchFieldProps {
  value: string;
  label: string;
  placeholder?: string;
  inputRef?: Ref<HTMLInputElement>;
  onChange?: (v: string) => void;
  onSubmit?: (v: string) => void;
  /** The main window's 搜索当前页 key takes the focus here. */
  findKey?: boolean;
  maxLength?: number;
}

export function SearchField({ value, label, placeholder, inputRef, onChange, onSubmit, findKey, maxLength }: SearchFieldProps) {
  const name = useContext(FindKey), shortcut = findKey ? name : '';
  const { t } = useTranslation('ui');
  const own = useRef<HTMLInputElement>(null);
  useImperativeHandle(inputRef, () => own.current!);
  useEffect(() => {
    if (!shortcut) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || !presses(e, shortcut) || overlayOpen()) return;
      // A tab kept mounted under another one leaves the key to the box in view.
      if (own.current?.closest('[hidden]')) return;
      e.preventDefault();
      own.current?.focus();
      own.current?.select();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shortcut]);

  return (
    <span className={styles.field} data-stub="SearchField">
      <Icon name="search" size={14} />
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
          if (e.nativeEvent.isComposing) return e.stopPropagation();
          if (e.key === 'Escape' && value) {
            // Handled: an overlay around the box closes on the next Esc, not this one.
            e.preventDefault();
            onChange?.('');
          } else if (e.key === 'Enter') onSubmit?.(value);
        }}
      />
      {shortcut && (
        <span className={styles.keys} aria-hidden="true">
          <Kbd>{hotkeyText(shortcut)}</Kbd>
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
