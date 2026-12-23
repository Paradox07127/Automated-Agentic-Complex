import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type DesktopState } from '../../../../bridge';
import { post } from '../../../../bridge/agentd';
import type { DesktopInboxReadResponse } from '../../../../bridge/agentd-routes.generated';
import { bridgeFailure, callErrorText, failureText } from '../../../../domain/errorText';
import { useDevMode } from '../../../../shell/devMode';
import { navRoute, type NavTarget } from '../../../../shell/nav';
import { usePlugins } from '../../../../shell/plugins';
import { useRuntimeSnapshot } from '../../../../data/runtimeSnapshot';
import { resolveWorkRoute } from '../../../../shell/resolveWorkRoute';
import { ErrBar } from '../../../../ui/ErrBar';
import { Btn } from '../../../../ui/Btn';
import { Icon } from '../../../../ui/Icon';
import { isStill } from '../../../../ui/still';
import { CharCard, CloseKey, DarkRow, NewsBanner, PowerMark, StatusLamp, StatusRow, YellowKey } from '../../../../ui/game';
import { consoleDemo } from './demos';
import { doingOf } from '../../bubble/doing';
import { statusCells, useRecent, waitingOf } from './model';
import { pathOf, QuitAsk, ROUND, rounded } from './Parts';
import { Keys } from './Tiles';
import styles from './ConsoleSlot.module.css';

interface ConsoleSlotProps {
  state: DesktopState | null;
  presence: unknown;
  close: () => void;
  maxHeight?: number | undefined;
}

/** The card's content width: 344 less its 1.5 px rims and the body's 12 px sides. */
const INNER = 317;
/** Her card's height, and 打开主窗口's beside it. */
const CARD_H = 66;
/** 打开主窗口's width and its gap from her card. */
const HOME_W = 96;
const HOME_GAP = 8;
const CARD_W = INNER - HOME_W - HOME_GAP;
/** Below this much room under the menu bar the card takes its short form before its middle scrolls. */
const TIGHT_BELOW = 540;

/** Menu bar popover, most needed first: her and the main window, what waits, the unread news, the main window's most used
 *  pages, then whether all is well. Decisions stay in the main window. */
export function ConsoleSlot({ state, presence, close, maxHeight }: ConsoleSlotProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const bridge = getBridge();
  const [note, setNote] = useState<{ message: string; detail?: string } | null>(null);
  const [switching, setSwitching] = useState(false);
  const [asking, setAsking] = useState(false);
  const cancelQuit = useCallback(() => setAsking(false), []);
  const [demo] = useState(() => (import.meta.env.MODE !== 'app' ? consoleDemo() : {}));
  const [runtime] = useRuntimeSnapshot();
  const plugins = usePlugins();
  const recent = useRecent();
  const [roster, setRoster] = useState<Awaited<ReturnType<typeof bridge.character.list>>>();
  useEffect(() => {
    if (!bridge.capabilities.avatar) return;
    let alive = true;
    void bridge.character.list().then((list) => { if (alive) setRoster(list); }).catch((e) => console.error('character list failed', e));
    return () => { alive = false; };
  }, [bridge]);
  const process = state?.pips.agentd.state;
  const backoff = state?.pips.agentd.backoff ?? null;
  const starting = process === 'starting' || process?.startsWith('backoff');
  const offline = demo.agentdDown || (process != null && process !== 'running' && process !== 'external');
  const configError = demo.configError ?? runtime?.config_error ?? null;
  const tight = maxHeight !== undefined && maxHeight < TIGHT_BELOW;
  const waiting = offline ? null : waitingOf(presence, state?.live);
  const unread = recent.filter((r) => r.unread);
  const character = state?.character ?? null;
  const head = roster?.find((c) => c.active)?.head ?? null;
  const newsHeight = tight ? 62 : 70;
  // The shared card and banner slabs, reshaped by the stylesheet; the banner keeps its sprite's margins.
  const shapes = {
    '--console-r': `${ROUND}px`,
    '--char-d': pathOf(rounded(0, 0, CARD_W, CARD_H, ROUND)),
    '--news-d': pathOf(rounded(INNER * 0.008, newsHeight * 0.029, INNER * 0.992, newsHeight * 0.983, ROUND)),
  } as CSSProperties;

  const go = (target: NavTarget) => {
    bridge.window.openMain(navRoute(target));
    close();
  };
  // The menu stays open: her card turns 隐藏 into 显示 and back once the shell says she changed.
  const toggle = async (hide: boolean) => {
    setNote(null);
    setSwitching(true);
    try {
      await bridge.desktop.action(hide ? 'hide' : 'show');
    } catch (e) {
      console.error('console hide/show failed', e);
      setNote({ message: t(hide ? 'console.hideFailed' : 'console.showFailed'), detail: failureText({ status: 0, ...bridgeFailure(e) }).text });
    } finally {
      setSwitching(false);
    }
  };
  const openAnnouncement = (id: string) => {
    void post<DesktopInboxReadResponse>('/desktop/inbox/read', { id }).then(
      (r) => (r.session_id === null ? close() : go({ page: 'overview', sel: r.session_id })),
      (e: unknown) => {
        console.error('open announcement failed', e);
        setNote({ message: t('console.openMessageFailed'), detail: callErrorText(e) });
      },
    );
  };
  const markAllRead = () => {
    void post('/desktop/inbox/read', { all: true }).catch((e) => {
      console.error('mark all read failed', e);
      setNote({ message: t('console.markReadFailed'), detail: callErrorText(e) });
    });
  };

  const dev = useDevMode();
  const cells = statusCells(runtime, state?.pips.helper, demo.agentdDown === true, dev);
  const hidden = state?.hidden === true;
  // Its name, Operator and doing lines need the full height in the short form too. 隐藏 or 显示 takes the arrow's place.
  const card = (
    <div className={styles.char}>
      <CharCard box={{ width: CARD_W, height: CARD_H }} compact name={character?.name ?? t('common:nav.operator')} head={head}
        doing={offline ? '—' : doingOf(presence).text} onClick={() => go({ page: 'character' })} />
      <span className={styles.show}>
        <Btn size="xs" icon={hidden ? 'eye' : 'privacy'} disabled={switching} onClick={() => void toggle(!hidden)}>
          {t(hidden ? 'console.show' : 'console.hide')}
        </Btn>
      </span>
    </div>
  );
  return (
    <section className={styles.card} style={maxHeight === undefined ? shapes : { ...shapes, maxHeight }} data-slot="console" data-region="" data-tight={tight || undefined}
      role="dialog" aria-label={t('console.label')}>
      <header className={styles.head}>
        {asking ? (
          <QuitAsk
            cancel={cancelQuit}
            quit={() => {
              setNote(null);
              void bridge.desktop.action('quit').catch((e) => {
                console.error('console quit failed', e);
                setAsking(false);
                setNote({ message: t('console.quitFailed') });
              });
            }}
          />
        ) : (
          <>
            <span className={styles.ttl}>
              <b>Agentic Complex</b>
            </span>
            <CloseKey box={{ width: 26, height: 26 }} icon="settings" label={t('common:nav.settings')} onClick={() => go({ page: 'settings' })} />
            <CloseKey box={{ width: 26, height: 26 }} icon="power" danger label={t('common:actions.quitAgenticComplex')} onClick={() => setAsking(true)} />
            <CloseKey box={{ width: 26, height: 26 }} label={t('console.closeMenu')} onClick={close} />
          </>
        )}
      </header>
      <div className={styles.body}>
        {configError != null ? (
          <div data-fix="config" role="group" aria-label={t('console.configError')}>
          <ErrBar message={t('console.configReadFailed')} detail={configError}
            actions={
              <>
                <Btn size="xs" icon="settings" onClick={() => go({ page: 'settings' })}>{t('console.openSettings')}</Btn>
                {dev && <Btn size="xs" icon="radio" onClick={() => go({ page: 'diag', item: 'agentd' })}>{t('console.viewDiagnostics')}</Btn>}
              </>
            } />
          </div>
        ) : (
          <>
            {offline && starting && (
              <div data-fix="agentd" role="group" aria-label={t('console.agentdStatus')}>
              <ErrBar tone="warning" message={t('console.agentdStarting')} detail={backoff != null ? t('console.retryIn', { seconds: backoff }) : undefined} />
              </div>
            )}
            <div className={styles.hero}>
              {card}
              <YellowKey label={t('console.openMain')} icon="side" autoFocus onClick={() => go({ page: 'home' })} />
            </div>
            {waiting && (
              <div data-sec="waiting">
                <DarkRow title={waiting.title} sub={waiting.kind} mark="new" compact onPress={() => {
                  if (state?.live?.on && state.live.pending) {
                    setNote(null);
                    void bridge.desktop.action('collaborate', 'focus').then(close, (e) => {
                      console.error('collaborate focus failed', e);
                      setNote({ message: t('console.openMessageFailed') });
                    });
                  } else go(resolveWorkRoute(plugins, { kind: 'pending' }));
                }}
                  end={<span className={styles.more}>{waiting.total > 1 && t('console.more', { count: waiting.total - 1 })}<Icon name="chev" size={16} /></span>} />
              </div>
            )}
            {unread.length > 0 && (
              <NewsBanner box={{ width: INNER, height: newsHeight }} still={isStill()}
                items={unread.map((r) => ({ id: r.id, kind: t('console.news'), title: r.text, at: r.time, go: () => openAnnouncement(r.id) }))}
                count={unread.length} onReadAll={markAllRead} />
            )}
            <Keys go={go} />
          </>
        )}
        {note && <ErrBar message={note.message} detail={note.detail} />}
        {cells.length > 0 && (
          <div className={styles.status}>
            {/* A failed cell is a link that is down: the same plug and 未接入 as the panels, its own word as the tip. Each opens its page. */}
            <StatusRow items={cells.map(({ to, ...c }) => ({ name: c.name, failed: c.tone === 'failed', onClick: to && (() => go(to)),
              state: c.tone === 'failed' ? <PowerMark state="unlinked" reason={c.label} /> : <StatusLamp size="sm" state={c.tone} label={c.label} /> }))} />
          </div>
        )}
      </div>
    </section>
  );
}
