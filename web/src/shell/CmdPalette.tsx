import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge, type DesktopState } from '../bridge';
import { openHelp } from '../features/help';
import { post, postJob, put, seg, setQuiet, stopWork } from '../bridge/agentd';
import type { ObservationPausedResponse } from '../bridge/agentd-routes.generated';
import { appNow } from '../bridge/clock';
import { keyText } from '../bridge/platformText';
import { useDeskConversations } from '../data/conversations';
import { useMemory } from '../data/memory';
import { refreshRuntime, useRuntimePublic } from '../data/runtime';
import { TASKS_KEY, tasksPage } from '../data/tasksBase';
import { gameClips } from '../design/gameClips.generated';
import i18next from '../i18n';
import { ellipsize, fromRuntimePublic, paused, type Task } from '../domain';
import { SAVED_QUERY, useSavedSettings } from '../data/settings';
import { useHotkeyLabels } from './hotkeys';
import { canContinue, notStopped, StopConfirm } from '../features/task';
import { errText } from '../features/error';
import { Empty, Icon, Kbd, pickTracks, Spinner, useExitFade, useGameClip, useOverlayFocus } from '../ui';
import { FeatureIcon, FootBar, isKitGlyph, KitGlyph, PalRow } from '../ui/game';
import { paletteItems, type PaletteItem, type PaletteRun, type PluginFlipRequest } from './CmdPalette.data';
import { PLUGIN_TABLE_KEY, pluginActions, readPluginTable } from './pluginTable';
import { look, lookTarget, openQuickInput, stopSpeech } from './desktopOps';
import { endQuiet, quietHeld } from '../surfaces/desktop/cmd/actions';
import { runtimeProblem } from '../pages/settings/runtimeProblem';
import { openTaskChat } from './chatInput';
import { useDevMode } from './devMode';
import { navigate } from './nav';
import { usePlugins } from './plugins';
import { ask, offline, timedOut } from './say';
import { pluginBlock } from './switches';
import { toast } from './toast';
import type { PageRoute } from './types';
import styles from './CmdPalette.module.css';

/** Ends all her wheel's 结束免打扰 does. The wheel resumes 观察 through the shell, which takes that from the desktop panels only. */
async function quietEnd(name: string, observing: boolean) {
  try {
    const ended = await endQuiet(observing ? async () => (await put<ObservationPausedResponse>('/observation/paused', paused(0))).paused_until === null : null);
    toast(i18next.t(ended ? 'surfaces:ring.receipt.quietEnd' : 'surfaces:ring.receipt.quietEndUnconfirmed'));
  } catch (e) {
    toast(i18next.t('surfaces:ring.receipt.failed', { name, reason: errText(e) }), { severity: 'danger' });
  }
}

async function quiet() {
  try {
    await setQuiet(appNow() + 30 * 60_000);
    toast(i18next.t('shell:palette.quiet.done'));
  } catch (e) {
    toast(i18next.t('shell:palette.quiet.fail', { reason: errText(e) }), { severity: 'danger', action: { label: i18next.t('common:actions.retry'), onClick: () => void quiet() } });
  }
}

/** Lands on settings › 内核's row, then the same read as its 「重新检测」. */
async function recheck(qc: QueryClient) {
  navigate({ page: 'settings', group: 'kernel', item: 'kcur' });
  toast(i18next.t('shell:palette.recheck.checking'));
  try {
    const view = fromRuntimePublic(await refreshRuntime(qc));
    const rt = view.runtimes.find((x) => x.id === view.selected);
    if (!rt) toast(i18next.t('shell:palette.recheck.noEngine'), { severity: 'danger' });
    else if (rt.authenticated === false) toast(i18next.t('shell:palette.recheck.notSignedIn', { name: rt.name }), { severity: 'warning' });
    else if (!view.ready) {
      const why = view.error ? runtimeProblem(view.error, view.selected, (await qc.fetchQuery(SAVED_QUERY)).saved).label : null;
      toast(why ? i18next.t('shell:palette.recheck.notReadyWhy', { name: rt.name, why }) : i18next.t('shell:palette.recheck.notReady', { name: rt.name }), { severity: 'warning' });
    } else toast(i18next.t('shell:palette.recheck.ready', { name: rt.name }), { severity: 'success' });
  } catch (e) {
    toast(i18next.t('shell:palette.recheck.fail', { reason: errText(e) }), { severity: 'danger' });
  }
}

/** External sessions are never offered. */
export async function stopTask(task: Task) {
  try {
    if (!(await stopWork(task, { run_id: task.run_id!, generation: task.generation }))) {
      toast(notStopped(task), { severity: 'danger' });
      return;
    }
    toast(i18next.t('shell:palette.stopTask.done', { title: task.title }));
  } catch (e) {
    toast(i18next.t('shell:palette.stopTask.fail', { reason: errText(e) }), { severity: 'danger', action: { label: i18next.t('common:actions.retry'), onClick: () => void stopTask(task) } });
  }
}

/** 派一个任务：the query as a background job under a short title, as 对话 queues one; the notice opens it. */
async function dispatch(qc: QueryClient, text: string) {
  const title = ellipsize(text, 16);
  try {
    const { job_id } = await postJob({ title, text });
    void qc.invalidateQueries({ queryKey: TASKS_KEY });
    toast(i18next.t('shell:palette.dispatch.done', { title }), { action: { label: i18next.t('common:actions.view'), onClick: () => navigate({ page: 'tasks', sel: `job:${job_id}` }) } });
  } catch (e) {
    if (timedOut(e) || offline(e))
      toast(i18next.t(timedOut(e) ? 'shell:palette.dispatch.timedOut' : 'shell:palette.dispatch.lost', { title }), { severity: 'warning', action: { label: i18next.t('shell:palette.dispatch.look'), onClick: () => navigate({ page: 'tasks' }) } });
    else toast(i18next.t('shell:palette.dispatch.fail', { reason: errText(e) }), { severity: 'danger', action: { label: i18next.t('common:actions.retry'), onClick: () => void dispatch(qc, text) } });
  }
}

/** A user plug-in's action from ⌘K, which lists it only with what it reads: the words after its name are its typed line. */
async function runPluginAction(r: Extract<PaletteRun, { kind: 'pluginAction' }>) {
  const target = r.inputs.includes('screenshot') ? await lookTarget() : null;
  if (target && 'why' in target) return toast(i18next.t('userPlugins:quick.failed', { reason: target.why }), { severity: 'danger' });
  try {
    await post(`/plugins/${seg(r.plugin)}/actions/${seg(r.action)}`, { ...(r.inputs.includes('typed') && { typed: r.text }), ...(target && { look_window: target.window }) });
  } catch (e) {
    toast(i18next.t('userPlugins:quick.failed', { reason: errText(e) }), { severity: 'danger' });
  }
}

const optionId = (i: number) => `ef-cmd-opt-${i}`;

/** popupIn: the veil darkens, then the panel shows; popupOut fades the whole popup. */
const PALETTE_IN = pickTracks(gameClips.popupIn, ['blur', 'body']);
const PALETTE_OUT = pickTracks(gameClips.popupOut, ['popup']);

/** Light paper panel over a darkened, blurred veil; a press on the veil closes it. Focus starts on its input, Esc closes it from
 *  anywhere inside, and closing gives focus back to where it was. */
function Popup({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useGameClip(PALETTE_IN, root, { autoplay: true });
  useExitFade(root, PALETTE_OUT);
  useOverlayFocus(panel, onClose);
  // The input is its one tab stop: the arrows pick the rows, and its keys work only while it has focus.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab') return;
    e.preventDefault();
    panel.current?.querySelector('input')?.focus();
  };
  return (
    <div ref={root} className={styles.scrim} data-g="popup">
      <span className={styles.veil} data-g="blur" data-part="veil" aria-hidden="true" onMouseDown={onClose} />
      {/* The panel is light paper in both themes, so its content reads light-theme tokens. */}
      <div ref={panel} className={styles.panel} role="dialog" aria-modal="true" aria-label={label} data-theme="light" data-g="body" onKeyDown={onKeyDown}>
        {children}
      </div>
    </div>
  );
}

/** ⌘K: jump to a page, search tasks / memory / deliveries (Enter lands on `sel=`), or run an action. `onFlip` turns a plug-in on or off. */
export function CmdPalette({ routes, onClose, onFlip }: { routes: PageRoute[]; onClose: () => void; onFlip: (r: PluginFlipRequest) => void }) {
  const { t } = useTranslation(['shell', 'common']);
  const [query, setQuery] = useState('');
  const [selKey, setSelKey] = useState<string | null>(null);
  const [stopping, setStopping] = useState<Task | null>(null);
  const keys = useHotkeyLabels();
  const plugins = usePlugins();
  const saved = useSavedSettings().data;
  const dev = useDevMode();
  const runtimeKernel = useRuntimePublic({ select: (r) => r.backend }).data;
  const kernel = saved?.kernel ?? runtimeKernel;
  const qc = useQueryClient();
  const [desk, setDesk] = useState<DesktopState | null>(null);
  useEffect(() => getBridge().desktop.onState(setDesk), []);
  const { quiet: silent, meeting, paused: observing } = quietHeld(desk, Date.now());
  const quietOn = silent || meeting || observing;
  const table = useQuery({ queryKey: PLUGIN_TABLE_KEY, queryFn: readPluginTable, staleTime: 10_000 });
  const manual = useQuery({ queryKey: ['manual'], queryFn: () => import('../features/codex/data'), staleTime: Number.POSITIVE_INFINITY }).data;
  const searching = query.trim() !== '';
  // Tasks at once for the stop rows, the rest once there is something to look for; each only while agentd serves it.
  const reads = { sessions: plugins.coding_sessions, agent: !pluginBlock('personal_agent', plugins) };
  const chatOn = !pluginBlock('light_ai', plugins);
  const tasks = useQuery({ ...tasksPage(reads), enabled: reads.sessions || reads.agent, staleTime: 30_000 });
  const memory = useMemory({ enabled: searching, staleTime: 30_000 });
  const topics = useDeskConversations({ enabled: searching && chatOn, staleTime: 30_000 });
  // Rows' hover moves the selection; the list is built again only when what it lists changes.
  const hits = useMemo(
    () => paletteItems(query, routes, { tasks: tasks.data?.tasks.filter((x) => x.source !== 'ext') ?? [], facts: memory.data?.facts ?? [], conversations: (chatOn && topics.data) || [] }, keys, plugins, { dev, saved: saved ?? null, pi: kernel == null ? null : String(kernel) === 'pi', quietOn }, pluginActions(table.data), manual),
    [query, routes, tasks.data, memory.data, chatOn, topics.data, keys, plugins, dev, saved, kernel, quietOn, table.data, manual],
  );
  // By key: rows the index read adds later do not move the selection off the row picked.
  const sel = Math.max(0, hits.findIndex((h) => h.key === selKey));
  const missing = [...(tasks.isError ? [t('common:nav.tasks')] : []), ...(memory.isError ? [t('common:nav.memory')] : []), ...(topics.isError ? [t('common:nav.chat')] : [])];
  const counted = new Set<string>([t('palette.groups.pages'), t('palette.groups.actions')]);

  const run = (item: PaletteItem) => {
    const r = item.run;
    if (r.kind === 'off') return;
    if (r.kind === 'stop') {
      setStopping(r.task);
      return;
    }
    onClose();
    if (r.kind === 'nav') navigate(r.target);
    else if (r.kind === 'desktop') void (r.op === 'look' ? look() : r.op === 'stopSpeech' ? stopSpeech() : openQuickInput());
    else if (r.kind === 'quiet') void quiet();
    else if (r.kind === 'quietEnd') void quietEnd(item.label, plugins.screen_awareness);
    else if (r.kind === 'plugin') onFlip(r);
    else if (r.kind === 'assign') openTaskChat();
    else if (r.kind === 'ask') void ask(r.text);
    else if (r.kind === 'dispatch') void dispatch(qc, r.text);
    else if (r.kind === 'codex') openHelp(r.detail);
    else if (r.kind === 'pluginAction') void runPluginAction(r);
    else void recheck(qc);
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const next = Math.min(Math.max(sel + step, 0), Math.max(0, hits.length - 1));
      setSelKey(hits[next]?.key ?? null);
      document.getElementById(optionId(next))?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      // ⌘↩ asks her whatever row is picked.
      const hit = e.metaKey || e.ctrlKey ? hits.find((h) => h.key === 'ask') : hits[sel];
      if (hit) run(hit);
    } else if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'n') {
      // ⌘N, shown on 派发任务's row: the palette is an open dialog, where the shell's own ⌘N does nothing.
      e.preventDefault();
      onClose();
      openTaskChat(query.trim());
    }
  };

  if (stopping) {
    return (
      <StopConfirm
        open
        target={stopping.title}
        resume={canContinue(stopping)}
        onCancel={onClose}
        onConfirm={() => {
          onClose();
          void stopTask(stopping).then(() => qc.invalidateQueries({ queryKey: TASKS_KEY }));
        }}
      />
    );
  }

  return (
    <Popup label={t('common:nav.quickSearch')} onClose={onClose}>
      <label className={styles.field}>
        <Icon name="search" size={16} />
        <input
          className={styles.input}
          value={query}
          placeholder={t('palette.placeholder')}
          aria-label={t('palette.inputLabel')}
          role="combobox"
          aria-expanded="true"
          aria-controls="ef-cmd-list"
          aria-activedescendant={hits.length ? optionId(sel) : undefined}
          onChange={(e) => {
            setQuery(e.target.value);
            setSelKey(null);
          }}
          onKeyDown={onKey}
        />
      </label>
      <div className={styles.list} role="listbox" id="ef-cmd-list">
        {searching && (tasks.isLoading || memory.isLoading || topics.isLoading) && <p className={styles.empty}><Spinner label={t('palette.loading')} /> {t('palette.loadingIndex')}</p>}
        {hits.length === 0 && <Empty inline title={t('palette.empty')} />}
        {hits.map((h, i) => (
          <Fragment key={h.key}>
            {h.group !== hits[i - 1]?.group && (
              <div className={styles.group} data-group={h.group}>
                {h.group}
                {/* The search hits' heading counts them itself; 直接做 has its two rows. */}
                {counted.has(h.group) && <span className={styles.count}>[{hits.filter((x) => x.group === h.group).length}]</span>}
              </div>
            )}
            <PalRow
              id={optionId(i)}
              selected={i === sel}
              disabled={h.run.kind === 'off'}
              icon={h.pluginIcon !== undefined ? <FeatureIcon name="icon_magnifier" src={h.pluginIcon} size={18} state="off" /> : h.icon && (isKitGlyph(h.icon) ? <KitGlyph name={h.icon} size={18} /> : <Icon name={h.icon} size={16} />)}
              label={h.label}
              hint={h.hint}
              keys={h.shortcut ? <Kbd>{keyText(h.shortcut)}</Kbd> : i === sel && <Kbd>↩</Kbd>}
              onHover={() => setSelKey(h.key)}
              onPress={() => run(h)}
            />
          </Fragment>
        ))}
        {searching && missing.length > 0 && <Empty inline title={t('palette.missing', { sources: missing.join(t('listSep')) })} />}
      </div>
      <FootBar
        look="paper"
        label={t('palette.keys')}
        hint={
          <Kbd
            variant="bar"
            paper
            items={[
              { keys: ['↑', '↓'], label: t('palette.select') },
              { keys: ['↩'], label: t('common:actions.open') },
              { keys: ['ESC'], label: t('common:actions.close') },
            ]}
          />
        }
      />
    </Popup>
  );
}
