import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { messageBlocks } from '../../../pages/chat/MessageText';
import type { NavTarget } from '../../../shell/nav';
import { Btn } from '../../../ui/Btn';
import { IconBtn } from '../../../ui/IconBtn';
import { CloseKey } from '../../../ui/game';
import { failOf, type Bar } from '../comm/commReducer';
import type { CommEntry } from './useQuickInput';
import bubble from './Bubble.module.css';
import styles from './CommWindow.module.css';

/** With her last line ended, nothing typed and no pointer on it, the window closes after this long. */
export const IDLE_MS = 30_000;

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
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const fail = bar.phase === 'error' ? failOf(bar) : null;
  return (
    <div className={`${bubble.say} ${styles.her}`} data-phase={bar.phase}>
      {bar.phase === 'thinking' ? <span className={bubble.sr}>{t('common:status.thinking')}</span> : messageBlocks(bar.text, bar.phase === 'streaming', false)}
      {live(bar) && (
        <span className={bubble.dots} aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      )}
      {fail && <p className={bubble.err}>{fail.reason}</p>}
      {fail?.next && (
        <span className={bubble.acts}>
          <Btn variant="ghost" size="sm" onClick={() => go(fail.next!.to)}>{fail.next.label}</Btn>
        </span>
      )}
      {bar.phase === 'interrupted' && <p className={bubble.note}>{t('bubble.interrupted')}</p>}
    </div>
  );
}

/**
 * 通讯窗, the game's remote comm: her head card on the left; her name between two rules over the last three rounds and the
 * input row on the right; ✕ on the top right corner. The log keeps to its newest words unless scrolled up, and its top fades once scrolled.
 */
export function CommWindow({ name, log, error, go, onOpenChat, onClose, children }: CommWindowProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const [head, setHead] = useState<string | null>(null);
  useEffect(() => {
    const bridge = getBridge();
    if (!bridge.capabilities.avatar) return;
    let alive = true;
    void bridge.character.list().then((list) => { if (alive) setHead(list.find((c) => c.active)?.head ?? null); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  const msgs = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [faded, setFaded] = useState(false);
  useLayoutEffect(() => {
    const el = msgs.current!;
    if (pinned.current) el.scrollTop = el.scrollHeight;
    setFaded(el.scrollTop > 0);
  }, [log]);

  const ref = useRef<HTMLElement>(null);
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
  return (
    <section
      ref={ref}
      className={styles.comm}
      role="dialog"
      aria-label={name}
      data-comm=""
      data-region=""
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onChange={() => setTyped((n) => n + 1)}
    >
      <div className={styles.port} aria-hidden="true">
        {head && <img className={styles.art} src={head} alt="" />}
      </div>
      <div className={styles.col}>
        <div className={styles.top}>
          <div className={styles.grip} data-drag="">
            <p className={bubble.name}>{name}</p>
          </div>
          <IconBtn icon="g-chat" size="sm" label={t('bubble.openInChat')} onClick={() => onOpenChat(last?.kind === 'her' ? last.bar.id : null)} />
          <CloseKey box={{ width: 26, height: 26 }} label={t('common:actions.close')} onClick={onClose} />
        </div>
        <div
          ref={msgs}
          className={styles.msgs}
          data-comm-log=""
          data-fade={faded ? '' : undefined}
          aria-live="polite"
          onScroll={(e) => {
            const el = e.currentTarget;
            pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 2;
            setFaded(el.scrollTop > 0);
          }}
        >
          {log.map((e) =>
            e.kind === 'you' ? (
              <p key={`you:${e.id}`} className={styles.you}>
                <span className={styles.mark}>{t('bubble.you')}</span>
                {e.text}
              </p>
            ) : (
              <Her key={`her:${e.bar.id}`} bar={e.bar} go={go} />
            ),
          )}
        </div>
        {error && <p className={bubble.err} role="alert">{error}</p>}
        {children}
      </div>
    </section>
  );
}
