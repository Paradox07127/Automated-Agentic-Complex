import styles from './ReqMark.module.css';

/** 不能关的设置行在控件位置放的灰胶囊（.cr-req，「必需」）：110 宽，能被 Tab 到，好让说明条写出原因。 */
export interface ReqMarkProps {
  /** 胶囊里的字 */
  children: string;
}

export function ReqMark({ children }: ReqMarkProps) {
  return (
    <span className={styles.req} data-stub="ReqMark" tabIndex={0}>
      {children}
    </span>
  );
}
