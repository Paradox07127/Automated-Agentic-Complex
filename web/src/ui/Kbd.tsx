import styles from './Kbd.module.css';

export interface KbdItem {
  keys: string[];
  label: string;
  more?: boolean;
}

export interface KbdProps {
  children?: string;
  paper?: boolean;
  variant?: 'key' | 'bar';
  items?: KbdItem[];
  held?: boolean;
}

const cjk = (text: string) => /[㐀-鿿]/.test(text) || undefined;

export function Kbd({ children = '', paper, variant = 'key', items = [], held }: KbdProps) {
  // The cap's 10 px letters are drawn hidden from screen readers (under the 11 px floor otherwise); the wrapper names the key.
  const cap = (k: string, stub?: string, key?: string) => (
    <span key={key} role="img" aria-label={k} className={styles.cap} data-stub={stub}>
      <kbd className={styles.kbd} aria-hidden="true" data-paper={paper || undefined} data-cjk={cjk(k)}>
        {k}
      </kbd>
    </span>
  );
  if (variant === 'bar')
    return (
      <span className={styles.bar} data-stub="Kbd" data-variant="bar" data-held={held || undefined}>
        {items.map((it) => (
          <span key={it.label} className={styles.item} data-item="" data-more={it.more || undefined}>
            <span className={styles.caps}>
              {it.keys.map((k, i) => cap(k, undefined, `${k}${i}`))}
            </span>
            {it.label}
          </span>
        ))}
      </span>
    );
  return cap(children, 'Kbd');
}
