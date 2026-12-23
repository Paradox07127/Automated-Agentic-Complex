import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge, type DesktopState, type SettingValue } from '../bridge';
import { saveRefused } from '../bridge/settings';
import { openHelp } from '../features/help';
import { AgentdCallError, get, post, postJob, put, seg, setMeeting, setQuiet } from '../bridge/agentd';
import type { ObservationPausedResponse } from '../bridge/agentd-routes.generated';
import { appNow } from '../bridge/clock';
import { CARD_TABLE } from '../bridge/components';
import { keyText } from '../bridge/platformText';
import { refreshRuntime, RUNTIME_KEY, useRuntimePublic } from '../data/runtime';
import { gameClips } from '../design/gameClips.generated';
import i18next from '../i18n';
import { ellipsize, fromRuntimePublic, paused, runCancel, splitCanonical, type Task, type WireRuntimePublic } from '../domain';
import { runtimeErrorOr } from '../domain/runtimeError';
import { useHotkeyLabels, useSavedSettingsRead } from './hotkeys';
import { canContinue, notStopped, StopConfirm } from '../features/task';
import { errText } from '../features/error';
import { Empty, Icon, Kbd, pickTracks, Spinner, useExitFade, useGameClip, useOverlayFocus } from '../ui';
import { FeatureIcon, FootBar, isKitGlyph, KitGlyph, PalRow } from '../ui/game';
import { isStill } from '../ui/still';
import { paletteItems, usePaletteIndex, type PaletteItem, type PaletteRun } from './CmdPalette.data';
import { PLUGIN_TABLE_KEY, pluginActions, readPluginTable } from './pluginTable';
import { look, lookTarget, openQuickInput, stopSpeech, useDesktopOff } from './desktopOps';
import { quietHeld } from '../surfaces/desktop/cmd/actions';
import { dailyOnAfter } from '../pages/settings/flip';
import { labelOf } from '../pages/settings/registry';
import { useDevMode } from './devMode';
import { navigate } from './nav';
import { getPlugins, pluginState, usePlugins } from './plugins';
import { pluginBlock, pluginSaveChanges, switchRoute } from './switches';
import type { WireCapabilities } from '../pages/diag/wire';
import { toast } from './toast';
import type { PageRoute } from './types';
import type { PluginId } from '../../../protocol/plugins/plugins.generated.mts';
import styles from './CmdPalette.module.css';

/** Ends all her wheel's 结束免打扰 does. The wheel resumes 观察 through the shell, which takes that from the desktop panels only. */
async function endQuiet(name: string, observing: boolean) {
  try {
    // In this order: ending quiet gives 开会 back as it was before it.
    const quiet = await setQuiet(null);
    const meeting = await setMeeting(false);
    const held = observing && (await put<ObservationPausedResponse>('/observation/paused', paused(0))).paused_until !== null;
    toast(i18next.t(quiet !== null || meeting || held ? 'surfaces:ring.receipt.quietEndUnconfirmed' : 'surfaces:ring.receipt.quietEnd'));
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
      const why = view.error ? runtimeErrorOr(view.error).label : null;
      toast(why ? i18next.t('shell:palette.recheck.notReadyWhy', { name: rt.name, why }) : i18next.t('shell:palette.recheck.notReady', { name: rt.name }), { severity: 'warning' });
    } else toast(i18next.t('shell:palette.recheck.ready', { name: rt.name }), { severity: 'success' });
  } catch (e) {
    toast(i18next.t('shell:palette.recheck.fail', { reason: errText(e) }), { severity: 'danger' });
  }
}

/** The values 功能's card switch saves for a plug-in and the prerequisites `withIds` turned on with it; only 「AI 对话」 needs the
 *  kernel: the saved one, else the one agentd runs; rejects when neither is read. */
async function pluginChanges(qc: QueryClient, id: PluginId, on: boolean, withIds: readonly PluginId[], savedKernel: SettingValue | undefined): Promise<Record<string, SettingValue>> {
  const kernel = ![id, ...withIds].includes('light_ai')
    ? 'pi'
    : savedKernel != null
      ? String(savedKernel)
      : await qc.fetchQuery({ queryKey: RUNTIME_KEY, queryFn: () => get<WireRuntimePublic>('/character/runtime'), staleTime: 30_000 }).then((r) => r.backend);
  const pi = kernel === 'pi';
  return Object.assign(pluginSaveChanges(id, on, pi), ...withIds.map((p) => pluginSaveChanges(p, true, pi)));
}

/** 开启 / 关闭 a plug-in: saved to config.json as its card on 功能 saves it; agentd runs it after its restart, offered in the notice
 *  unless the host restarts it on its own. 屏幕感知 off, 语音 where agentd says it would be slow, and 和角色打牌 without its card
 *  table go to their card instead, which asks first. */
async function flipPlugin(qc: QueryClient, id: PluginId, on: boolean, withIds: readonly PluginId[], savedKernel: SettingValue | undefined) {
  if (id === 'screen_awareness' && !on) return navigate(switchRoute(id));
  const bridge = getBridge();
  const name = i18next.t(`plugins:${id}`);
  const fail = (reason: string) =>
    toast(i18next.t('shell:palette.plugin.fail', { name, reason }), { severity: 'danger', action: { label: i18next.t('shell:palette.plugin.goCard'), onClick: () => navigate(switchRoute(id)) } });
  try {
    if (on && [id, ...withIds].includes('voice')) {
      const slow = await get<WireCapabilities>('/capabilities?voice_speed=1').then((c) => c.voice_slow === true, () => false);
      if (slow) {
        navigate(switchRoute('voice'));
        return;
      }
    }
    if (on && id === 'card_game' && (await bridge.components.list())?.every((c) => c.id !== CARD_TABLE)) {
      navigate(switchRoute(id));
      return;
    }
    const r = await bridge.settings.save(await pluginChanges(qc, id, on, withIds, savedKernel));
    if (r.error) {
      fail(saveRefused(r.error));
      return;
    }
    if (id === 'daily_brief' && on) dailyOnAfter(Promise.resolve(true), { notify: ({ message, ...opts }) => toast(message, opts) });
    if (r.notApplied.length) {
      toast(i18next.t('settings:model.savedNeedsRestart', { list: r.notApplied.map(labelOf).join(i18next.t('settings:listSep')) }), { severity: 'warning' });
      return;
    }
    const auto = r.restart === 'backend';
    toast(
      auto
        ? i18next.t(on ? 'shell:palette.plugin.turnedOnAuto' : 'shell:palette.plugin.turnedOffAuto', { name })
        : i18next.t(on ? 'shell:palette.plugin.turnedOn' : 'shell:palette.plugin.turnedOff', { name }),
      auto
        ? {}
        : {
            action: {
              label: i18next.t('common:actions.restartBackgroundService'),
              onClick: () =>
                void bridge.supervisor.restart('agentd').then(
                  () => toast(i18next.t('settings:model.restarting'), { severity: 'success' }),
                  () => toast(i18next.t('settings:model.restartFailed'), { severity: 'danger' }),
                ),
            },
          },
    );
  } catch (e) {
    fail(errText(e));
  }
}

/** By id prefix: a role job cancels its job, a character ledger row its task, any other row its run. External sessions are never offered. */
export async function stopTask(task: Task) {
  const { kind, raw } = splitCanonical(task.id);
  try {
    if (kind === 'job') {
      const { cancelled } = await post<{ cancelled: boolean }>(`/agent/jobs/${seg(raw)}/cancel`, {});
      if (!cancelled) {
        toast(notStopped(task), { severity: 'warning' });
        return;
      }
    } else if (task.target === 'character') await post(`/tasks/${seg(raw)}/cancel`, {});
    else if (task.run_id) await post(`/agent/runs/${seg(task.run_id)}/cancel`, runCancel(task));
    else return;
    toast(i18next.t('shell:palette.stopTask.done', { title: task.title }));
  } catch (e) {
    toast(i18next.t('shell:palette.stopTask.fail', { reason: errText(e) }), { severity: 'danger', action: { label: i18next.t('common:actions.retry'), onClick: () => void stopTask(task) } });
  }
}

/** agentd took the request but did not answer in time. */
const timedOut = (e: unknown) => e instanceof AgentdCallError && e.status === 0 && e.code === 'timeout';
/** The bridge says offline also when the connection dropped after agentd took the request. */
const offline = (e: unknown) => e instanceof AgentdCallError && e.status === 0 && e.code === 'offline';

/** 问角色：the query as the user's line in her current topic, then 对话 to read her answer. 重试 after a dropped connection sends
 *  the same key, so agentd answers a say it already took with its first reply; after any answer a new key, as agentd replays it. */
async function ask(text: string, key: string = crypto.randomUUID()) {
  try {
    await post('/say', { text }, { 'Idempotency-Key': key });
    navigate({ page: 'chat' });
  } catch (e) {
    if (timedOut(e)) toast(i18next.t('shell:palette.ask.timedOut', { text: ellipsize(text, 16) }), { severity: 'warning', action: { label: i18next.t('shell:palette.ask.look'), onClick: () => navigate({ page: 'chat' }) } });
    else toast(i18next.t('shell:palette.ask.fail', { reason: errText(e) }), { severity: 'danger', action: { label: i18next.t('common:actions.retry'), onClick: () => void ask(text, offline(e) ? key : undefined) } });
  }
}

/** 派一个任务：the query as a background job under a short title, as 对话 queues one; the notice opens it. */
async function dispatch(qc: QueryClient, text: string) {
  const title = ellipsize(text, 16);
  try {
    const { job_id } = await postJob({ title, text });
    void qc.invalidateQueries({ queryKey: ['cmd-palette'] });
    toast(i18next.t('shell:palette.dispatch.done', { title }), { action: { label: i18next.t('common:actions.view'), onClick: () => navigate({ page: 'tasks', sel: `job:${job_id}` }) } });
  } catch (e) {
    if (timedOut(e) || offline(e))
      toast(i18next.t(timedOut(e) ? 'shell:palette.dispatch.timedOut' : 'shell:palette.dispatch.lost', { title }), { severity: 'warning', action: { label: i18next.t('shell:palette.dispatch.look'), onClick: () => navigate({ page: 'tasks' }) } });
    else toast(i18next.t('shell:palette.dispatch.fail', { reason: errText(e) }), { severity: 'danger', action: { label: i18next.t('common:actions.retry'), onClick: () => void dispatch(qc, text) } });
  }
}

/** ⌘N 派发任务: the task editor; while personal_agent cannot be used the card that fixes it on 功能, saying why. */
export function openTaskEditor() {
  const b = pluginBlock('personal_agent', getPlugins());
  if (b) toast(i18next.t('shell:newTask.blocked', { reason: b.reason }), { severity: 'warning' });
  navigate(b ? b.to : { page: 'tasks', create: 'role', focus: 'task-create' });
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

/** The name of an index path that did not answer. */
function missingLabel(path: string): string {
  if (path === '/agent/tasks') return i18next.t('shell:palette.missingSource.agentTasks');
  if (path === '/tasks') return i18next.t('shell:palette.missingSource.operatorTasks');
  if (path === '/memory') return i18next.t('common:nav.memory');
  if (path === '/conversations') return i18next.t('common:nav.chat');
  if (path === '/sessions') return i18next.t('plugins:coding_sessions');
  return i18next.t('shell:palette.missingSource.other');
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
  useGameClip(PALETTE_IN, root, { autoplay: !isStill() });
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

/** ⌘K: jump to a page, search tasks / memory / deliveries (Enter lands on `sel=`), or run an action. */
export function CmdPalette({ routes, onClose }: { routes: PageRoute[]; onClose: () => void }) {
  const { t } = useTranslation(['shell', 'common']);
  const [query, setQuery] = useState('');
  const [selKey, setSelKey] = useState<string | null>(null);
  const [stopping, setStopping] = useState<Task | null>(null);
  const data = usePaletteIndex();
  const off = useDesktopOff();
  const keys = useHotkeyLabels();
  const plugins = usePlugins();
  const saved = useSavedSettingsRead().data;
  const dev = useDevMode();
  const runtimeKernel = useRuntimePublic({ select: (r) => r.backend }).data;
  const kernel = saved?.kernel ?? runtimeKernel;
  const qc = useQueryClient();
  const [desk, setDesk] = useState<DesktopState | null>(null);
  useEffect(() => getBridge().desktop.onState(setDesk), []);
  const quietOn = quietHeld(desk, Date.now()).quiet;
  const table = useQuery({ queryKey: PLUGIN_TABLE_KEY, queryFn: readPluginTable, staleTime: 10_000 });
  const manual = useQuery({ queryKey: ['manual'], queryFn: () => import('../features/codex/data'), staleTime: Number.POSITIVE_INFINITY }).data;
  // Rows' hover moves the selection; the list is built again only when what it lists changes.
  const hits = useMemo(
    () => paletteItems(query, routes, data.data, off, keys, plugins, { dev, saved: saved ? pluginState(saved as Record<string, SettingValue | undefined>) : null, pi: kernel == null ? null : String(kernel) === 'pi', quietOn }, pluginActions(table.data), manual),
    [query, routes, data.data, off, keys, plugins, dev, saved, kernel, quietOn, table.data, manual],
  );
  // By key: rows the index read adds later do not move the selection off the row picked.
  const sel = Math.max(0, hits.findIndex((h) => h.key === selKey));
  const searching = query.trim() !== '';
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
    else if (r.kind === 'quietEnd') void endQuiet(item.label, plugins.screen_awareness);
    else if (r.kind === 'plugin') void flipPlugin(qc, r.id, r.on, r.with, saved?.kernel as SettingValue | undefined);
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
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'n') {
      // ⌘N, shown on 派发任务's row: the palette is an open dialog, where the shell's own ⌘N does nothing.
      e.preventDefault();
      onClose();
      openTaskEditor();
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
          void stopTask(stopping).then(() => qc.invalidateQueries({ queryKey: ['cmd-palette'] }));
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
        {searching && data.isPending && <p className={styles.empty}><Spinner label={t('palette.loading')} /> {t('palette.loadingIndex')}</p>}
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
        {searching && data.data && data.data.missing.length > 0 && (
          <Empty inline title={t('palette.missing', { sources: [...new Set(data.data.missing.map(missingLabel))].join(t('listSep')) })} />
        )}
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
