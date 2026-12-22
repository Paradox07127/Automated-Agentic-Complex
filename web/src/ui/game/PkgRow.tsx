import type { ReactNode } from 'react';
import { Icon } from '../Icon';
import { PickBox } from './PickBar';
import styles from './PkgRow.module.css';

/** 角色包列表的标题行（样机 .cr-pkh）：返回圆键、18 px 标题、一条细线、「共占用 n MB」，右端操作键。 */
export interface PkgHeadProps {
  /** 左端返回键（RoundKey） */
  back: ReactNode;
  /** 标题 */
  title: string;
  /** 细线后的合计（可带 <b>） */
  total?: ReactNode;
  /** 右端操作键 */
  children?: ReactNode;
}

export function PkgHead({ back, title, total, children }: PkgHeadProps) {
  return (
    <div className={styles.head} data-stub="PkgHead">
      {back}
      <h2>{title}</h2>
      <i className={styles.line} aria-hidden="true" />
      {total != null && <span className={styles.total}>{total}</span>}
      {children}
    </div>
  );
}

/** 角色包一行（样机 .cr-pk）：64 高深色行，分列：64 方头像（当前那位右上一枚编队标）、名字和拉丁名、版本和下面的装上日期、
 *  里面有什么、标签、大小；行尾操作键在悬停或聚焦时浮在标签位上。bad 是损坏的包：头像位换成橙色警示、名字变灰。
 *  给了 open 时头像和名字是一个键（换成她）；给了 pick 时整行是勾选框的标签，勾选框在行左外侧。 */
export interface PkgRowProps {
  /** 头像（CharacterArt）；损坏的包不给，画警示图标 */
  head?: ReactNode;
  /** 头像右上的标（FormationMark） */
  mark?: ReactNode;
  name: string;
  /** 拉丁名 */
  en?: string | undefined;
  /** 版本（损坏的写「—」） */
  version: string;
  /** 版本下的一行小字（装上日期） */
  sub?: string | undefined;
  /** 里面有什么（「外观 4 套 │ 导入动作 2 个」） */
  own?: string | undefined;
  /** 标签和行内键（在桌面、角色包损坏、重新导入） */
  tags?: ReactNode;
  /** 大小 */
  size: string;
  /** 悬停或聚焦时出现的键（导出、卸载…）；灰掉的一直显示 */
  acts?: ReactNode;
  /** 损坏的包 */
  bad?: boolean;
  /** 头像和名字是一个键 */
  open?: { onClick: () => void; disabled?: boolean; title?: string | undefined; target?: boolean };
  /** 多选：整行是勾选框的标签 */
  pick?: { checked: boolean; onChange: () => void; label: string };
}

export function PkgRow({ head, mark, name, en, version, sub, own, tags, size, acts, bad, open, pick }: PkgRowProps) {
  const who = (
    <>
      <span className={styles.hd}>
        {bad ? (
          <i className={styles.warn} aria-hidden="true">
            <Icon name="warn" size={24} />
          </i>
        ) : (
          head
        )}
      </span>
      <span className={styles.nm}>
        <b title={name}>{name}</b>
        {en && <small title={en}>{en}</small>}
      </span>
      {/* After the name: read after it, drawn at the head's top right. */}
      {mark != null && <span className={styles.mk}>{mark}</span>}
    </>
  );
  const rest = (
    <>
      <span className={styles.ver} title={version}>
        {version}
        {sub && <small title={sub}>{sub}</small>}
      </span>
      <span className={styles.own} title={own}>
        {own}
      </span>
      {/* The row is dark in both themes. */}
      <span className={styles.tg} data-theme="dark">
        {tags}
      </span>
      <span className={`${styles.sz} num`}>{size}</span>
    </>
  );
  return (
    <li className={styles.row} data-stub="PkgRow" data-depth="" data-bad={bad || undefined} data-picked={pick?.checked || undefined}>
      {pick ? (
        <label className={styles.all}>
          <input type="checkbox" className={styles.box} checked={pick.checked} aria-label={pick.label} onChange={pick.onChange} />
          <span className={styles.lead}>
            <PickBox picked={pick.checked} />
          </span>
          {who}
          {rest}
        </label>
      ) : (
        <>
          {open ? (
            // aria-disabled, not disabled: focus on it is what shows the row's keys to the keyboard.
            <button
              type="button"
              className={styles.who}
              data-target={open.target || undefined}
              aria-disabled={open.disabled || undefined}
              title={open.title}
              onClick={open.disabled ? undefined : open.onClick}
            >
              {who}
            </button>
          ) : (
            <span className={styles.who}>{who}</span>
          )}
          {rest}
          {acts != null && <span className={styles.acts}>{acts}</span>}
        </>
      )}
    </li>
  );
}
