import { Fragment, useEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../../design/gameClips.generated';
import type { NavTarget } from '../../../shell/nav';
import { actionHint, usePluginTableOnce } from '../../../shell/pluginTable';
import { useGameClip } from '../../../ui/fx/useGameClip';
import { CloseKey, CommFloat } from '../../../ui/game';
import { useHover } from '../../stack/useHover';
import { isLive, type Bar } from '../comm/commReducer';
import { StopAct } from './Acts';
import { LineEnd, LineText } from './Speech';
import { firstOf, TalkLine, useHead, usePinned } from './TalkFloat';
import type { CommEntry } from './useQuickInput';
import bubble from './Bubble.module.css';
import talk from './TalkFloat.module.css';
import styles from './CommWindow.module.css';

/** With her last line ended, nothing typed or recording and no pointer on it, the window closes after this long. */
const IDLE_MS = 30_000;

interface CommWindowProps {
  name: string;
  log: CommEntry[];
  error: string | null;
  /** A line from outside the talk (a decision that did not go out); unlike `error`, it does not open the window. */
  note: ReactNode;
  go: (to: NavTarget) => void;
  /** 重试 of a failed line of hers; undefined hides it. */
  retryOf: (bar: Bar) => (() => void) | undefined;
  /** 停止, while her line in the log is still coming; null hides it. */
  onStop: (() => void) | null;
  onClose: () => void;
  /** The input row. */
  children: ReactNode;
}

/** One line of hers: whole, with the squares while she thinks or streams, and why and the next step when it failed. */
function Her({ bar, go, retry }: { bar: Bar; go: (to: NavTarget) => void; retry: (() => void) | undefined }) {
  return (
    <div className={`${bubble.say} ${styles.her}`} data-phase={bar.phase}>
      <LineText bar={bar} />
      <LineEnd bar={bar} go={go} retry={retry} />
    </div>
  );
}

/**
 * 通讯窗, a comm float over the scene: her lines and the user's, the input row under the white line; ✕ on the top right corner. Before anything is said it is the input capsule alone. The log keeps to its newest words unless scrolled up,
 * and its top fades once scrolled. It takes the talk float's place when the talk turns into a dialog.
 */
export function CommWindow({ name, log, error, note, go, retryOf, onStop, onClose, children }: CommWindowProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const head = useHead();
  const msgs = usePinned<HTMLDivElement>(log);

  const { ref, hovered, handlers } = useHover<HTMLElement>();
  useGameClip(gameClips.snsDialogChange, ref, { autoplay: true });
  // Typing restarts the idle timer without a render.
  const idle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const restart = useRef(() => {});
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const talking = log.some((e) => e.kind === 'her' && isLive(e.bar));
  const plugins = usePluginTableOnce(log.some((e) => e.kind === 'her' && e.bar.plugin));
  useEffect(() => {
    if (talking || hovered) return;
    const start = () => {
      clearTimeout(idle.current);
      idle.current = setTimeout(() => {
        const busy = ref.current?.querySelector('textarea')?.value || ref.current?.querySelector('[data-icon="mic"][aria-pressed="true"]');
        if (!busy) closeRef.current();
      }, IDLE_MS);
    };
    restart.current = start;
    start();
    return () => {
      restart.current = () => {};
      clearTimeout(idle.current);
    };
  }, [talking, hovered, log]);

  const who = (i: number) => log[i]?.kind ?? null;
  const own = { role: 'dialog', 'aria-label': name, ...handlers, onChange: () => restart.current() } as const;
  // Nothing said yet: the input capsule alone, without the window.
  if (log.length === 0 && !error) {
    return (
      <section ref={ref} className={styles.capsule} data-comm="" data-region="" {...own}>
        {children}
        {note}
      </section>
    );
  }
  return (
    <CommFloat
      ref={ref}
      name={name}
      speaking={talking}
      g={{ head: 'head', body: 'messages' }}
      close={<CloseKey box={{ width: 24, height: 24 }} label={t('common:actions.close')} onClick={onClose} />}
      foot={children}
      data-comm=""
      data-region=""
      {...own}
    >
      <div ref={msgs.ref} className={talk.log} data-comm-log="" data-fade={msgs.faded ? '' : undefined} aria-live="polite" onScroll={msgs.onScroll}>
        {log.map((e, i) =>
          e.kind === 'you' ? (
            <TalkLine key={`you:${e.id}`} who="you" first={firstOf(who, i)} head={head} name={name}>
              {e.text}
            </TalkLine>
          ) : (
            <Fragment key={`her:${e.bar.id}`}>
              {/* Her answer to a plug-in action: which plug-in and what it read, above her words. */}
              {e.bar.plugin && actionHint(plugins, e.bar.plugin) && (
                <p className={styles.plugin} data-plugin={e.bar.plugin}>
                  {actionHint(plugins, e.bar.plugin)}
                </p>
              )}
              <TalkLine who="her" first={firstOf(who, i)} head={head} name={name} of={e.of} live>
                <Her bar={e.bar} go={go} retry={retryOf(e.bar)} />
              </TalkLine>
            </Fragment>
          ),
        )}
      </div>
      {onStop && (
        <div className={bubble.btns}>
          <StopAct onStop={onStop} />
        </div>
      )}
      {error && <p className={bubble.err} role="alert">{error}</p>}
      {note}
    </CommFloat>
  );
}
