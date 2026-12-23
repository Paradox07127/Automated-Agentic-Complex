import styles from './ReqMark.module.css';

/** 不能关的设置行在控件位置放的灰胶囊（.cr-req，「必需」） */
export interface ReqMarkProps {
  children: string;
}

export function ReqMark({ children }: ReqMarkProps) {
  return (
    <span className={styles.req} data-stub="ReqMark" tabIndex={0}>
      {children}
    </span>
  );
}
