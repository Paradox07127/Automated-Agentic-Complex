import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ContextMenu, type MenuItem } from '../../ui';
import { HeadStrip } from '../../ui/game';
import type { ChatCharacter } from './useChatData';
import styles from './CharTabs.module.css';

/** Her head art in a round face, else a drawn head-and-shoulders. */
export function Face({ c }: { c: ChatCharacter | undefined }) {
  const [failed, setFailed] = useState<string | null>(null);
  const src = c?.head;
  return (
    <span className={styles.face} aria-hidden="true">
      {src && failed !== src ? <img src={src} alt="" onError={() => setFailed(src)} /> : <i className={styles.generic} />}
    </span>
  );
}

export interface CharTabsProps {
  chars: ChatCharacter[];
  selected: string | null;
  /** The character on the desktop (`/state`). */
  present: string | null;
  onPick: (id: string) => void;
  menuFor: (c: ChatCharacter) => MenuItem[];
}

/** The characters' heads in the header, as the board draws them: no formation mark and no add slot (this row picks whose topics show, not
 * who is on the desktop); screen readers hear which one is on the desktop. Q / E step through them, a right click opens her menu. */
export function CharTabs({ chars, selected, present, onPick, menuFor }: CharTabsProps) {
  const { t } = useTranslation('chat');
  const [ctx, setCtx] = useState<{ id: string; at: { x: number; y: number } } | null>(null);
  const [shownFor, setShownFor] = useState(selected);
  if (shownFor !== selected) {
    setShownFor(selected);
    setCtx(null);
  }
  const open = chars.find((c) => c.id === ctx?.id);
  return (
    <>
      <HeadStrip
        label={t('charTabs.label')}
        tabs
        keys
        current={selected}
        onPick={onPick}
        onMenu={(id, at) => setCtx({ id, at })}
        heads={chars.map((c) => ({ id: c.id, name: c.name, head: c.head, ariaLabel: c.id === present ? t('charTabs.onDesk', { name: c.name }) : c.name }))}
      />
      <ContextMenu label={open?.name ?? ''} items={open ? menuFor(open) : []} at={open ? (ctx?.at ?? null) : null} onClose={() => setCtx(null)} />
    </>
  );
}
