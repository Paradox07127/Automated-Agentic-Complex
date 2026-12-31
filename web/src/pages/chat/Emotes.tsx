import { useCallback, useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { UiLanguage } from '../../../../protocol/i18n/language.mts';
import type { Emote } from '../../../../protocol/ui-bridge/desktop.mts';
import { useExitFade } from '../../ui';
import { placePopup, useAway, usePopupLayer } from '../../ui/popup';
import styles from './Emotes.module.css';

const COLUMNS = 5;

/** An emote with its meaning in the empty foot of its picture. */
export function EmoteFace({ src, name }: { src: string; name: string }) {
  return (
    <span className={styles.face}>
      <img src={src} alt="" draggable={false} />
      <span>{name}</span>
    </span>
  );
}

interface EmoteBoardProps {
  emotes: readonly Emote[];
  /** Around the key it opens over, which gets the focus back. */
  root: RefObject<HTMLElement | null>;
  /** name: in the display language. */
  onPick: (emote: Emote, name: string) => void;
  onClose: () => void;
}

/** The emotes in rows as the game lists them; a pick closes it. */
export function EmoteBoard({ emotes, root, onPick, onClose }: EmoteBoardProps) {
  const { t, i18n } = useTranslation('chat');
  const board = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const place = useCallback(() => placePopup(root.current!.getBoundingClientRect(), board.current!.offsetWidth, board.current!.scrollHeight, 'right', Infinity), [root]);
  const layer = usePopupLayer(true, root, place);
  const placed = layer !== undefined;
  useAway(true, onClose, [board], opener);
  useExitFade(board);
  useLayoutEffect(() => {
    if (!placed) return;
    opener.current = root.current!.querySelector('button');
    board.current!.querySelector('button')!.focus({ preventScroll: true });
  }, [placed]);
  const close = () => {
    onClose();
    opener.current?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const cells = [...board.current!.querySelectorAll('button')];
    const at = cells.findIndex((cell) => cell === document.activeElement);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, ArrowDown: at + COLUMNS, ArrowUp: at < COLUMNS ? at : at - COLUMNS, Home: 0, End: cells.length }[e.key];
    if (to === undefined && e.key !== 'Tab') return;
    e.preventDefault();
    if (to === undefined) close();
    else cells[Math.max(0, Math.min(to, cells.length - 1))]!.focus();
  };
  return createPortal(
    <div ref={board} role="menu" aria-label={t('composer.emotes')} className={styles.board} style={{ ...layer?.place, '--columns': COLUMNS } as CSSProperties} onKeyDown={onKeyDown}>
      {emotes.map((emote) => {
        const name = emote.name[i18n.language as UiLanguage];
        const pick = () => {
          close();
          onPick(emote, name);
        };
        return (
          <button key={emote.id} type="button" role="menuitem" tabIndex={-1} className={styles.cell} onClick={pick}>
            <EmoteFace src={emote.icon} name={name} />
          </button>
        );
      })}
    </div>,
    document.body,
  );
}
