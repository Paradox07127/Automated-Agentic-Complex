import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { getBridge, type DesktopState } from '../../../../bridge';
import { keyText } from '../../../../bridge/platformText';
import { navRoute, type NavTarget } from '../../../../shell/nav';
import { usePlugins } from '../../../../shell/plugins';
import { resolveWorkRoute } from '../../../../shell/resolveWorkRoute';
import { ErrBar } from '../../../../ui/ErrBar';
import { Icon } from '../../../../ui/Icon';
import { CharCard, CloseKey, DarkRow, ExitKey, NewsBanner, PowerMark, PowerState, StatusLamp, StatusRow, TopIcon, WhiteCapsule, YellowKey } from '../../../../ui/game';
import { consoleDemo } from './demos';
import { doingOf, statusCells, useRecent, useRuntime, waitingOf } from './model';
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
/** Her card's height. */
const CARD_H = 66;
/** Below this much room under the menu bar the card takes its short form before its middle scrolls. */
const TIGHT_BELOW = 540;

/** Menu bar popover: whether all is well and what waits, the main window, and the switches that must work while she
 *  cannot be clicked. Decisions stay in the main window. */
export function ConsoleSlot({ state, presence, close, maxHeight }: ConsoleSlotProps) {
  const bridge = getBridge();
  const [note, setNote] = useState<string | null>(null);
  const [working, setWorking] = useState<'input' | 'restart' | null>(null);
  const [asking, setAsking] = useState(false);
  const cancelQuit = useCallback(() => setAsking(false), []);
  const [demo] = useState(consoleDemo);
  const runtime = useRuntime();
  const plugins = usePlugins();
  const recent = useRecent();
  const [roster, setRoster] = useState<Awaited<ReturnType<typeof bridge.character.list>>>();
  useEffect(() => {
    if (!bridge.capabilities.avatar) return;
    let alive = true;
    void bridge.character.list().then((list) => { if (alive) setRoster(list); }).catch(() => {});
    return () => { alive = false; };
  }, [bridge]);
  const process = state?.pips.agentd.state;
  const backoff = state?.pips.agentd.backoff ?? null;
  const starting = process === 'starting' || process?.startsWith('backoff');
  const offline = demo.agentdDown || (process != null && process !== 'running' && process !== 'external');
  const configError = demo.configError ?? runtime?.config_error ?? null;
  const noAvatar = runtime != null && !['running', 'external'].includes(runtime.processes.avatar.state);
  const tight = maxHeight !== undefined && maxHeight < TIGHT_BELOW;
  const waiting = offline ? null : waitingOf(presence);
  const unread = recent.filter((r) => r.unread);
  const character = state?.character ?? null;
  const head = roster?.find((c) => c.active)?.head ?? null;
  const newsHeight = tight ? 62 : 70;
  // The shared card and banner slabs, reshaped by the stylesheet; the banner keeps its sprite's margins.
  const shapes = {
    '--console-r': `${ROUND}px`,
    '--char-d': pathOf(rounded(0, 0, INNER, CARD_H, ROUND)),
    '--news-d': pathOf(rounded(INNER * 0.008, newsHeight * 0.029, INNER * 0.992, newsHeight * 0.983, ROUND)),
  } as CSSProperties;

  const go = (target: NavTarget) => {
    bridge.window.openMain(navRoute(target));
    close();
  };
  const quickInput = async () => {
    setNote(null);
    setWorking('input');
    try {
      await bridge.desktop.action('quickInput');
      close();
    } catch {
      setNote('未能打开快速输入，请重试。');
    } finally {
      setWorking(null);
    }
  };
  const restart = async () => {
    if (working === 'restart') return;
    setNote(null);
    setWorking('restart');
    try {
      await bridge.supervisor.restart('agentd');
      setNote('已请求重启后台');
    } catch {
      setNote('未能重启后台，请在诊断中查看详情。');
    } finally {
      setWorking(null);
    }
  };
  const openAnnouncement = (id: string) => {
    void bridge.desktop.openAnnouncement(id).then(close, () => setNote('未能打开这条播报，请重试。'));
  };
  const markAllRead = () => {
    void bridge.desktop.markAllRead().catch(() => setNote('未能标为已读，请重试。'));
  };

  const cells = statusCells(runtime, state?.pips.helper, offline);
  // Its name, Operator and doing lines need the full height in the short form too.
  const card = (
    <CharCard box={{ width: INNER, height: CARD_H }} compact name={character?.name ?? '角色'} head={head}
      doing={offline ? '—' : (doingOf(presence) ?? '—')} onClick={() => go({ page: 'character' })} />
  );
  return (
    <section className={styles.card} style={maxHeight === undefined ? shapes : { ...shapes, maxHeight }} data-slot="console" data-region="" data-tight={tight || undefined}
      role="dialog" aria-label="Agentic Complex 菜单">
      <header className={styles.head}>
        {asking ? (
          <QuitAsk cancel={cancelQuit} quit={() => void bridge.desktop.action('quit')} />
        ) : (
          <>
            <span className={styles.ttl}>
              <b>Agentic Complex</b>
            </span>
            <ExitKey onClick={() => setAsking(true)} />
            <TopIcon box={{ width: 44, height: 44 }} icon="settings" label="设置" named onClick={() => go({ page: 'settings' })} />
            <CloseKey box={{ width: 26, height: 26 }} label="关闭菜单" onClick={close} />
          </>
        )}
      </header>
      <div className={styles.body}>
        {cells.length > 0 && (
          <div className={styles.status}>
            {/* A failed cell is a link that is down: the same plug and 未接入 as the panels, its own word as the tip. */}
            <StatusRow items={cells.map((c) => ({ name: c.name, failed: c.tone === 'failed',
              state: c.tone === 'failed' ? <PowerMark state="unlinked" reason={c.label} /> : <StatusLamp size="sm" state={c.tone} label={c.label} /> }))} />
          </div>
        )}
        {configError != null ? (
          <div data-fix="配置" role="group" aria-label="配置出错">
          <ErrBar message="配置读取失败" detail={configError}
            actions={
              <>
                <WhiteCapsule label="打开设置" icon="settings" tone="accent" size="sm" onClick={() => go({ page: 'settings' })} />
                <WhiteCapsule label="查看诊断" icon="radio" size="sm" onClick={() => go({ page: 'diag', item: 'agentd' })} />
              </>
            } />
          </div>
        ) : (
          <>
            {offline && starting && (
              <div data-fix="后台" role="group" aria-label="后台服务状态">
              <ErrBar tone="warning" message="后台服务正在启动，就绪后将自动连接" detail={backoff != null ? `${backoff} 秒后自动重试` : undefined} />
              </div>
            )}
            {offline && !starting ? (
              <div data-fix="后台" role="group" aria-label="后台服务无响应">
                <PowerState hud state="unlinked" mode="block" title="后台服务无响应" reason="角色当前无法接收或回复消息"
                  action={{ label: '重启后台服务', onClick: () => void restart() }}>
                  {card}
                </PowerState>
              </div>
            ) : (
              card
            )}
            <YellowKey label="打开主窗口" icon="side" micro="Home" block hint={keyText('⌘0')} autoFocus onClick={() => go({ page: 'home' })} />
            {waiting && (
              <div data-sec="waiting">
                <DarkRow title={waiting.title} sub={waiting.kind} mark="new" compact onPress={() => go(resolveWorkRoute(plugins, { kind: 'pending' }))}
                  end={<span className={styles.more}>{waiting.total > 1 && `还有 ${waiting.total - 1} 项`}<Icon name="chev" size={16} /></span>} />
              </div>
            )}
            {unread.length > 0 && (
              <NewsBanner box={{ width: INNER, height: newsHeight }} still={document.documentElement.classList.contains('still')}
                items={unread.map((r) => ({ kind: '播报', title: r.text, at: r.time, go: () => openAnnouncement(r.id) }))}
                count={unread.length} onReadAll={markAllRead} />
            )}
            <Keys state={state} offline={offline} noAvatar={noAvatar} tight={tight} quickInput={() => void quickInput()} quickBusy={working === 'input'}
              say={setNote} />
          </>
        )}
        {note && <p className={styles.note} role="status">{note}</p>}
      </div>
    </section>
  );
}
