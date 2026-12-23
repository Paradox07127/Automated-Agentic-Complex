import styles from './FilePlate.module.css';

/** 档案页左下名牌（游戏档案页 .cr-plate） */
export interface FilePlateProps {
  name: string;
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
