import styles from './Kbd.module.css';

/** 一条键位说明：几个键连成一段，后面是它做什么。 */
export interface KbdItem {
  /** 键帽文字，按顺序连成一段，如 ['Q', 'E'] */
  keys: string[];
  /** 做什么 */
  label: string;
  /** 次要的：窄窗（宽 < 1200 或高 < 620）时收起 */
  more?: boolean;
}

/** 键帽：最小 18×18，深底浅边、圆角 3，10 号粗体大写（lg 20 高）；paper 是纸面上的浅色键（浅底深字灰边）。键上的字对读屏隐藏，键名由外层的读屏名称读出。variant="bar" 是一条键位说明（底栏左区、面板脚注）：每条的键连成一段，条与条之间空 14。 */
export interface KbdProps {
  /** 按键文字（单个键帽） */
  children?: string;
  /** 18 / 20 高，默认 md */
  size?: 'md' | 'lg';
  /** 挂在桌面结构线上：hud-row 底、text-1 字，白色桌面上也够对比度 */
  hud?: boolean;
  /** 纸面上的浅色键（命令面板底栏） */
  paper?: boolean;
  /** key：单个键帽；bar：一条键位说明，用 items */
  variant?: 'key' | 'bar';
  /** bar 的各条说明 */
  items?: KbdItem[];
  /** bar 只在按住 ⌘ / Ctrl 时显示 */
  held?: boolean;
}

const cjk = (text: string) => /[㐀-鿿]/.test(text) || undefined;

export function Kbd({ children = '', size = 'md', hud, paper, variant = 'key', items = [], held }: KbdProps) {
  // The cap's 10 px letters are drawn hidden from screen readers (under the 11 px floor otherwise); the wrapper names the key.
  const cap = (k: string, stub?: string, key?: string) => (
    <span key={key} role="img" aria-label={k} className={styles.cap} data-stub={stub}>
      <kbd className={styles.kbd} aria-hidden="true" data-size={size} data-hud={hud || undefined} data-paper={paper || undefined} data-cjk={cjk(k)}>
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
