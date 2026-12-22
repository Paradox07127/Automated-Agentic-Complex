import styles from './Ground.module.css';

/** 页面底（.bg-*）：铺满父元素的一层，放在内容之下。dark 深底（左上淡标志、左下斜纹）、paper 纸面（右下 PRTS 字样、左侧细竖线）、frost 浅磨砂（中偏右最亮、顶上一道暗影）、stage 浅灰台面。两个主题都一样。 */
export interface GroundProps {
  tone: 'dark' | 'paper' | 'frost' | 'stage';
}

export function Ground({ tone }: GroundProps) {
  return <div className={styles.ground} data-stub="Ground" data-tone={tone} aria-hidden="true" />;
}
