import { useState, type ComponentProps } from 'react';
import { Bubble } from './Bubble';
import styles from './ChatLine.module.css';

/** 对话页的一条消息（.c-body .g-msg）：42 px 方头像（细白框，她用头像原图；你是灰底上的好友图标）加气泡；同一人连着说的几句只有第一句带头像，后面留出头像的位置。 */
export interface ChatLineProps extends Omit<ComponentProps<typeof Bubble>, 'head' | 'name'> {
  /** 她的头像图；你的一侧不用给 */
  head?: string | undefined;
}

function Head({ src, me }: { src: string | undefined; me: boolean }) {
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <span className={styles.head} data-head="" data-me={me || undefined} aria-hidden="true">
      {!me && src && failed !== src && <img src={src} alt="" onError={() => setFailed(src)} />}
    </span>
  );
}

export function ChatLine({ head, kind = 'her', first = true, ...bubble }: ChatLineProps) {
  return (
    <div className={styles.line} data-stub="ChatLine" data-kind={kind}>
      <span className={styles.slot}>{first && <Head src={head} me={kind === 'me'} />}</span>
      <Bubble kind={kind} head={false} first={first} {...bubble} />
    </div>
  );
}
