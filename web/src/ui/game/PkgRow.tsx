import type { ReactNode } from 'react';
import { Icon } from '../Icon';
import { PickBox } from './PickBar';
import styles from './PkgRow.module.css';

/** 角色包列表的标题行（样机 .cr-pkh） */
export interface PkgHeadProps {
  back: ReactNode;
  title: string;
  total?: ReactNode;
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

/** 角色包一行（样机 .cr-pk） */
export interface PkgRowProps {
  /** 头像（CharacterArt）；损坏的包不给，画警示图标 */
  head?: ReactNode;
  mark?: ReactNode;
  name: string;
  en?: string | undefined;
  version: string;
  sub?: string | undefined;
  own?: string | undefined;
  tags?: ReactNode;
  size: string;
  acts?: ReactNode;
  bad?: boolean;
  open?: { onClick: () => void; disabled?: boolean; title?: string | undefined; target?: boolean };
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
