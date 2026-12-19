import styles from './Ground.module.css';

/** 页面底（.bg-*）：铺满父元素的一层，放在内容之下。dark 深底（左上淡标志、左下斜纹）、blur 灰绿虚化底、paper 纸面（右下 PRTS 字样、左侧细竖线）、stage 浅灰台面。两个主题都一样。 */
export interface GroundProps {
  /** 默认 dark */
  tone?: 'dark' | 'blur' | 'paper' | 'stage';
}

export function Ground({ tone = 'dark' }: GroundProps) {
  return <div className={styles.ground} data-stub="Ground" data-tone={tone} aria-hidden="true" />;
}
