import { useState, type ComponentProps } from 'react';
import { Icon } from '../Icon';
import { Bubble } from './Bubble';
import styles from './ChatLine.module.css';

/** 对话页的一条消息（.c-body .g-msg） */
export interface ChatLineProps extends Omit<ComponentProps<typeof Bubble>, 'head' | 'name'> {
  head?: string | undefined;
}

function Head({ src, me }: { src: string | undefined; me: boolean }) {
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <span className={styles.head} data-head="" data-me={me || undefined} aria-hidden="true">
      {src && failed !== src ? <img src={src} alt="" onError={() => setFailed(src)} /> : <Icon name="user" size={20} />}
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
