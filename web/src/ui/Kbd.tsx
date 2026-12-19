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

/** 键帽：最小 18×18，深底浅边、圆角 3，11 号粗体大写（lg 20 高）。variant="bar" 是一条键位说明（底栏左区、面板脚注）：每条的键连成一段，条与条之间空 14。 */
export interface KbdProps {
  /** 按键文字（单个键帽） */
  children?: string;
  /** 18 / 20 高，默认 md */
  size?: 'md' | 'lg';
  /** 挂在桌面结构线上：hud-row 底、text-1 字，白色桌面上也够对比度 */
  hud?: boolean;
  /** key：单个键帽；bar：一条键位说明，用 items */
  variant?: 'key' | 'bar';
  /** bar 的各条说明 */
  items?: KbdItem[];
  /** bar 只在按住 ⌘ / Ctrl 时显示 */
  held?: boolean;
}

const cjk = (text: string) => /[㐀-鿿]/.test(text) || undefined;

export function Kbd({ children = '', size = 'md', hud, variant = 'key', items = [], held }: KbdProps) {
  if (variant === 'bar')
    return (
      <span className={styles.bar} data-stub="Kbd" data-variant="bar" data-held={held || undefined}>
        {items.map((it) => (
          <span key={it.label} className={styles.item} data-item="" data-more={it.more || undefined}>
            <span className={styles.caps}>
              {it.keys.map((k, i) => (
                <kbd key={`${k}${i}`} className={styles.kbd} data-size={size} data-hud={hud || undefined} data-cjk={cjk(k)}>
                  {k}
                </kbd>
              ))}
            </span>
            {it.label}
          </span>
        ))}
      </span>
    );
  return (
    <kbd className={styles.kbd} data-stub="Kbd" data-size={size} data-hud={hud || undefined} data-cjk={cjk(children)}>
      {children}
    </kbd>
  );
}
