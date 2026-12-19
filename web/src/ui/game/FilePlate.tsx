import styles from './FilePlate.module.css';

/** 档案页左下名牌（游戏档案页 .cr-plate）：40 px 细体白字名字带软影，下面一枚深色半透明小胶囊，游戏音频图标后写当前声线。放不下时省略号，悬停看全文。 */
export interface FilePlateProps {
  /** 名字 */
  name: string;
  /** 胶囊里的一行（「声线·si」） */
  line: string;
}

export function FilePlate({ name, line }: FilePlateProps) {
  return (
    <div className={styles.plate} data-stub="FilePlate">
      <h2 className={styles.name} title={name}>
        {name}
      </h2>
      <span className={styles.line} title={line}>
        {line}
      </span>
    </div>
  );
}
