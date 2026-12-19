import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../../design/gameClips.generated';
import type { NavTarget } from '../../../shell/nav';
import { useGameClip } from '../../../ui/fx/useGameClip';
import { IconBtn } from '../../../ui/IconBtn';
import { CloseKey } from '../../../ui/game';
import type { Bar } from '../comm/commReducer';
import { LineEnd, LineText } from './Speech';
import { firstOf, TalkHead, TalkLine, useHead, usePinned } from './TalkFloat';
import type { CommEntry } from './useQuickInput';
import bubble from './Bubble.module.css';
import talk from './TalkFloat.module.css';
import styles from './CommWindow.module.css';

/** With her last line ended, nothing typed and no pointer on it, the window closes after this long. */
const IDLE_MS = 30_000;

const live = (b: Bar) => b.phase === 'thinking' || b.phase === 'streaming';

export interface CommWindowProps {
  name: string;
  log: CommEntry[];
  error: string | null;
  go: (to: NavTarget) => void;
  /** 在对话页打开: the turn of her last line, when there is one. */
  onOpenChat: (turn: string | null) => void;
  onClose: () => void;
  /** The input row. */
  children: ReactNode;
}

/** One line of hers: whole, with the squares while she thinks or streams, and why and the next step when it failed. */
function Her({ bar, go }: { bar: Bar; go: (to: NavTarget) => void }) {
  return (
    <div className={`${bubble.say} ${styles.her}`} data-phase={bar.phase}>
      <LineText bar={bar} />
      <LineEnd bar={bar} go={go} />
    </div>
  );
}

/**
 * 通讯窗, the game's remote comm: the talk float's title bar and rows (TalkFloat) with the input row in place of its foot;
 * 在对话页打开 on the title bar, ✕ on the panel's top right corner. The log keeps to its newest words unless scrolled up,
 * and its top fades once scrolled. It takes the talk float's place as the game switches a dialog (snsDialogChange).
 */
export function CommWindow({ name, log, error, go, onOpenChat, onClose, children }: CommWindowProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const head = useHead();
  const msgs = usePinned<HTMLDivElement>(log);

  const ref = useRef<HTMLElement>(null);
  useGameClip(gameClips.snsDialogChange, ref, { autoplay: true });
  const [hovered, setHovered] = useState(false);
  const [typed, setTyped] = useState(0);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const talking = log.some((e) => e.kind === 'her' && live(e.bar));
  useEffect(() => {
    if (talking || hovered) return;
    const t = setTimeout(() => {
      if (!ref.current?.querySelector('textarea')?.value) closeRef.current();
    }, IDLE_MS);
    return () => clearTimeout(t);
  }, [talking, hovered, typed, log]);

  const last = log.findLast((e) => e.kind === 'her' && e.of === 'line');
  const who = (i: number) => log[i]?.kind ?? null;
  return (
    <section
      ref={ref}
      className={`${talk.frame} ${styles.comm}`}
      role="dialog"
      aria-label={name}
      data-comm=""
      data-region=""
      data-theme="dark"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onChange={() => setTyped((n) => n + 1)}
    >
      <TalkHead name={name} speaking={talking} g="head" tools={<IconBtn icon="g-chat" size="sm" label={t('bubble.openInChat')} onClick={() => onOpenChat(last?.kind === 'her' ? last.bar.id : null)} />} />
      <div className={talk.panel} data-talk-panel="" data-g="messages">
        <div className={talk.x} data-region="">
          <CloseKey box={{ width: 26, height: 26 }} label={t('common:actions.close')} onClick={onClose} />
        </div>
        <div ref={msgs.ref} className={talk.log} data-comm-log="" data-fade={msgs.faded ? '' : undefined} aria-live="polite" onScroll={msgs.onScroll}>
          {log.map((e, i) =>
            e.kind === 'you' ? (
              <TalkLine key={`you:${e.id}`} who="you" first={firstOf(who, i)} head={head} name={name}>
                {e.text}
              </TalkLine>
            ) : (
              <TalkLine key={`her:${e.bar.id}`} who="her" first={firstOf(who, i)} head={head} name={name} of={e.of} live>
                <Her bar={e.bar} go={go} />
              </TalkLine>
            ),
          )}
        </div>
        {error && <p className={bubble.err} role="alert">{error}</p>}
        {children}
      </div>
    </section>
  );
}
