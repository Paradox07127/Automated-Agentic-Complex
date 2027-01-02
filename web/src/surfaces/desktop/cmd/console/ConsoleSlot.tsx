import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge, type DesktopState } from '../../../../bridge';
import { get } from '../../../../bridge/agentd';
import type { StackPayload } from '../../../../bridge/protocol';
import { watchStack } from '../../../../bridge/stackWatch';
import { readMessages, useMessages } from '../../../../data/messages';
import { formatClock } from '../../../../../../protocol/ui-bridge/time.mts';
import { AGENT_NAME, fromSession, type WireSession } from '../../../../domain';
import { explain } from '../../../../domain/errorText';
import { useDevMode } from '../../../../shell/devMode';
import { navRoute, type NavTarget } from '../../../../shell/nav';
import { usePlugins } from '../../../../shell/plugins';
import { useRuntimeSnapshot, useBackendRecovering } from '../../../../data/runtimeSnapshot';
import { resolveWorkRoute } from '../../../../shell/resolveWorkRoute';
import { ErrBar } from '../../../../ui/ErrBar';
import { Btn } from '../../../../ui/Btn';
import { Icon } from '../../../../ui/Icon';
import { CharCard, CloseKey, DarkRow, NewsBanner, StatusRow, YellowKey } from '../../../../ui/game';
import { type DesktopPresence, doingOf, uncarded } from '../../tags/presence';
import { useCharacterList } from '../../hooks/useActiveCharacter';
import { CharacterArt } from '../../../../ui/CharacterArt';
import { switchCharacter } from '../../../../features/character/switchCharacter';
import { reasonOrOff, reasonText } from '../../reason';
import { statusCells, waitingOf } from './model';
import { pathOf, QuitAsk, ROUND, rounded } from './Parts';
import { Keys } from './Tiles';
import styles from './ConsoleSlot.module.css';

interface ConsoleSlotProps {
  state: DesktopState | null;
  presence: DesktopPresence | null;
  close: () => void;
  maxHeight?: number | undefined;
}

/** The card's content width: 344 less its 1.5 px rims and the body's 12 px sides. */
const INNER = 317;
/** Her card's height, and 打开主窗口's beside it. */
const CARD_H = 66;
/** 打开主窗口's width and its gap from her card. */
/** How soon the titles of the waiting sessions are read again after a failure. */
const REREAD_MS = 5000;
const HOME_W = 96;
const HOME_GAP = 8;
const CARD_W = INNER - HOME_W - HOME_GAP;
/** Below this much room under the menu bar the card takes its short form before its middle scrolls. */
const TIGHT_BELOW = 540;

/** Menu bar popover, most needed first: her and the main window, what waits, the unread news, the main window's most used
 *  pages, then whether all is well. Decisions stay in the main window. */
export function ConsoleSlot({ state, presence, close, maxHeight }: ConsoleSlotProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins', 'character']);
  const bridge = getBridge();
  const [note, setNote] = useState<{ message: string; detail?: string } | null>(null);
  const [changingVisibility, setChangingVisibility] = useState(false);
  const [asking, setAsking] = useState(false);
  const cancelQuit = useCallback(() => setAsking(false), []);
  const runtime = useRuntimeSnapshot();
  const plugins = usePlugins();
  const roster = useCharacterList();
  const [choosing, setChoosing] = useState(false);
  const [target, setTarget] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const locked = changingVisibility || target !== null || runtime?.character.switching === true;
  const process = state ? runtime?.processes.agentd.state : undefined;
  const backoff = runtime?.processes.agentd.backoff ?? null;
  const offline = process != null && process !== 'running';
  const recovering = useBackendRecovering(offline);
  const configError = runtime?.config_error ?? null;
  const tight = maxHeight !== undefined && maxHeight < TIGHT_BELOW;
  const live = !offline && state?.live?.on && state.live.pending ? state.live : null;
  const waiting = offline ? null : waitingOf(presence);
  const [cards, setCards] = useState<StackPayload['cards'] | null>(null);
  useEffect(() => watchStack((p) => setCards(p.cards)), []);
  const loose = offline || !cards ? [] : uncarded(presence, cards).map((s) => s.id);
  const sessions = useQuery({
    queryKey: ['console-sessions', ...loose],
    queryFn: async () => (await get<{ sessions: WireSession[] }>('/sessions')).sessions.map(fromSession),
    enabled: loose.length > 0,
    placeholderData: keepPreviousData,
    refetchInterval: (q) => (q.state.status === 'error' && REREAD_MS),
  });
  const unread = useMessages().data?.filter((m) => m.unread) ?? [];
  const character = state?.character ?? null;
  const choices = state?.characters ?? [];
  const canChoose = choices.some(c => c.id !== character?.id);
  const expanded = choosing && canChoose && !asking && configError == null;
  const dismiss = useCallback(() => {
    setChoosing(false);
    trigger.current?.focus();
  }, []);
  useEffect(() => {
    if (!expanded) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      dismiss();
    };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [expanded, dismiss]);
  const choose = async ({ id, name }: DesktopState['characters'][number]) => {
    if (locked || id === character?.id) return;
    setNote(null);
    // The choices are disabled while the switch runs, which would drop the focus.
    trigger.current?.focus();
    setTarget(id);
    const failure = await switchCharacter(id);
    setTarget(null);
    if (failure?.failure.code === 'superseded') return;
    if (failure) setNote({ message: t('character:name.switchFailed', { name }), detail: failure.reason });
    else dismiss();
  };
  const said = note && <ErrBar message={note.message} detail={note.detail} />;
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
    setChangingVisibility(true);
    try {
      await bridge.desktop.action(hide ? 'hide' : 'show');
    } catch (e) {
      setNote({ message: t(hide ? 'console.hideFailed' : 'console.showFailed'), detail: reasonText(e) });
    } finally {
      setChangingVisibility(false);
    }
  };
  const openAnnouncement = (id: string) => {
    void readMessages({ id }).then(
      (to) => (to ? go(to) : close()),
      (e: unknown) => setNote({ message: t('console.openMessageFailed'), detail: explain(e).text }),
    );
  };
  const markAllRead = () => {
    void readMessages({ all: true }).catch((e: unknown) => setNote({ message: t('console.markReadFailed'), detail: explain(e).text }));
  };

  const waitRow = (key: string, title: string, sub: string, onPress: () => void, more = 0) => (
    <div key={key} data-sec="waiting">
      <DarkRow title={title} sub={sub} mark="new" compact onPress={onPress}
        end={<span className={styles.more}>{more > 0 && t('console.more', { count: more })}<Icon name="chev" size={16} /></span>} />
    </div>
  );
  const waits = [
    live && waitRow('live', t('live.review'), t('live.focus'), () => {
      setNote(null);
      void bridge.desktop.action('collaborate', 'focus').then(close, (e) => {
        console.error('collaborate focus failed', e);
        setNote({ message: t('console.openMessageFailed') });
      });
    }),
    waiting && waitRow('pending', waiting.title, waiting.kind, () => go(resolveWorkRoute(plugins, { kind: 'pending' })), waiting.more),
    // Until its title is read a session goes by its tool's name.
    ...(sessions.data || sessions.isFetched ? loose : []).map((id) => {
      const s = sessions.data?.find((x) => x.id === id);
      const tool = AGENT_NAME[id.split(':')[0]!] ?? id;
      return waitRow(id, s?.title ?? tool, s ? `${t(s.state === 'awaiting_input' ? 'common:status.awaitingAnswer' : 'common:status.awaitingApproval')} · ${s.agent}` : t('common:status.pending'), () => {
        setNote(null);
        void bridge.open.jumpToSession(id).then((note) => {
          if (note) bridge.desktop.notice(note);
          close();
        }, (e: unknown) => setNote({ message: t('chip.actionFailed', { reason: reasonOrOff(e) }) }));
      });
    }),
  ];

  const dev = useDevMode();
  const cells = statusCells(runtime, dev);
  const hidden = state?.hidden === true;
  // Buttons are siblings of the card so switching never opens the character page.
  const card = (
    <div className={styles.char}>
      <CharCard box={{ width: CARD_W, height: CARD_H }} compact name={character?.name ?? t('common:nav.operator')} head={roster.find(c => c.id === character?.id)?.head ?? null}
        doing={offline ? '—' : doingOf(presence).label} onClick={() => go({ page: 'character' })} />
      <span className={styles.show}>
        <Btn size="xs" disabled={locked} onClick={() => void toggle(!hidden)}>
          {t(hidden ? 'console.show' : 'console.hide')}
        </Btn>
        {canChoose && <Btn ref={trigger} size="xs" pressed={expanded} label={t('console.switchLabel')} aria-expanded={expanded}
          aria-controls={expanded ? 'console-characters' : undefined} disabled={locked} onClick={() => { setChoosing(!expanded); setNote(null); }}>
          {t('console.switch')}
        </Btn>}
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
            <b className={styles.ttl}>Agentic Complex</b>
            <CloseKey box={{ width: 26, height: 26 }} icon="settings" label={t('common:nav.settings')} onClick={() => go({ page: 'settings' })} />
            <CloseKey box={{ width: 26, height: 26 }} icon="power" danger label={t('common:actions.quitAgenticComplex')} onClick={() => { setChoosing(false); setAsking(true); }} />
            <CloseKey box={{ width: 26, height: 26 }} label={t('console.closeMenu')} onClick={close} />
          </>
        )}
      </header>
      <div className={styles.body}>
        {configError != null ? (
          <>
          <div data-fix="config" role="group" aria-label={t('console.configError')}>
          <ErrBar message={t('console.configReadFailed')} detail={configError}
            actions={
              <>
                <Btn size="xs" icon="settings" onClick={() => go({ page: 'settings' })}>{t('console.openSettings')}</Btn>
                {dev && <Btn size="xs" icon="radio" onClick={() => go({ page: 'diag', item: 'agentd' })}>{t('console.viewDiagnostics')}</Btn>}
              </>
            } />
          </div>
          {said}
          </>
        ) : (
          <>
            {offline && (
              <div data-fix="agentd" role="group" aria-label={t('console.agentdStatus')}>
              <ErrBar tone="warning" message={t(recovering ? 'common:status.backendRecovering' : 'common:status.backendDown')} detail={recovering && backoff != null ? t('console.retryIn', { seconds: backoff }) : undefined}
                actions={!recovering && <Btn size="xs" icon="radio" onClick={() => go({ page: 'diag', item: 'agentd' })}>{t('console.viewDiagnostics')}</Btn>} />
              </div>
            )}
            <div className={styles.hero}>
              {card}
              <YellowKey label={t('console.openMain')} icon="side" autoFocus onClick={() => go({ page: 'home' })} />
            </div>
            {expanded && (
              <div id="console-characters" className={styles.choices} role="group" aria-label={t('console.switchLabel')}>
                {choices.map(c => {
                  const current = c.id === character?.id;
                  return (
                    <button key={c.id} type="button" disabled={current || locked} aria-current={current || undefined}
                      aria-label={current ? c.name : t('character:heads.switchTo', { name: c.name })} onClick={() => void choose(c)}>
                      <CharacterArt src={roster.find(row => row.id === c.id)?.head} name={c.name} kind="head" shape="round" w={28} h={28} />
                      <span title={c.name}>{c.name}</span>
                      {current ? <Icon name="check" size={16} /> : target === c.id ? <small role="status">{t('character:heads.switching')}</small> : null}
                    </button>
                  );
                })}
              </div>
            )}
            {said}
            {waits}
            <NewsBanner box={{ width: INNER, height: newsHeight }}
              items={unread.map((r) => ({ id: r.id, kind: t('console.news'), title: r.text, at: formatClock(r.at * 1000), go: () => openAnnouncement(r.id) }))}
              onReadAll={markAllRead} onAll={() => go({ page: 'inbox' })} />
            <Keys go={go} hotkeys={state?.hotkeys} />
          </>
        )}
        {cells.length > 0 && (
          <div className={styles.status}>
            {/* A failed cell is a link that is down: the same plug and 未接入 as the panels, its own word as the tip. Each opens its page. */}
            <StatusRow failedAs="plug" items={cells.map(({ to, ...c }) => ({ ...c, onClick: to && (() => go(to)) }))} />
          </div>
        )}
      </div>
    </section>
  );
}
