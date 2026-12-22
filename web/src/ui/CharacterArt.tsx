import { useState, type CSSProperties } from 'react';
import styles from './CharacterArt.module.css';

/** Page CSS shows its common/ decorations only under html[data-art]; an app built without art never gets it. */
function markArt(): void {
  // Inside the app, or a local preview built with `VITE_AC_ART=1` and `/art` mounted; a plain browser has no art, and a 404 would log a console error.
  if (window.agenticComplex == null && import.meta.env.VITE_AC_ART !== '1') return;
  const probe = new Image();
  probe.onload = () => {
    document.documentElement.dataset.art = '';
  };
  probe.src = 'art/brand/emblem.png';
}
markArt();

/** 角色头像 / 立绘：有图时铺满裁切（头像顶对齐）；没有或读不出来时是游戏的空缩略图：灰色渐变底（样机衣柜格 .cr-fit .th）中间是名字的首字；没给名字时是一枚干员档案图标（charinfo_icon）。 */
export interface CharacterArtProps {
  /** `CharacterEntry.head` / `.portrait` */
  src?: string | undefined;
  /** 角色名：没有图时写它的首字 */
  name?: string | undefined;
  /** 头像或立绘 */
  kind: 'head' | 'portrait';
  /** 宽 */
  w: number;
  /** 高 */
  h: number;
}

/** The first letter or digit of a name, past its opening quotes and marks. */
const initial = (name: string) => /[\p{L}\p{N}]/u.exec(name)?.[0].toUpperCase();

export function CharacterArt({ src, name, kind, w, h }: CharacterArtProps) {
  const [failed, setFailed] = useState<string>();
  const url = src !== failed ? src : undefined;
  const size = { '--art-w': `${w}px`, '--art-h': `${h}px`, '--art-min': `${Math.min(w, h)}px` } as CSSProperties;
  return (
    <span className={styles.frame} data-stub="CharacterArt" data-kind={kind} data-empty={url ? undefined : ''} style={size}>
      {url ? <img className={styles.art} data-kind={kind} src={url} width={w} height={h} alt="" onError={() => setFailed(url)} /> : <i className={styles.empty} data-initial={(name && initial(name)) || undefined} aria-hidden="true" />}
    </span>
  );
}
