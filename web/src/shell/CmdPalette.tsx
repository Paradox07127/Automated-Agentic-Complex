import { Fragment, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge, type SettingValue } from '../bridge';
import { saveRefused } from '../bridge/settings';
import { get, post, put, seg } from '../bridge/agentd';
import { appNow } from '../bridge/clock';
import { keyText } from '../bridge/platformText';
import { refreshRuntime, RUNTIME_KEY, useRuntimePublic } from '../data/runtime';
import { gameClips } from '../design/gameClips.generated';
import i18next from '../i18n';
import { fromRuntimePublic, quiet as quietBody, runCancel, splitCanonical, type Task, type WireRuntimePublic } from '../domain';
import { RUNTIME_ERROR, RUNTIME_ERROR_UNKNOWN } from '../domain/runtimeError';
import { useHotkeyLabels, useSavedSettingsRead } from './hotkeys';
import { notStopped, resumeOf, StopConfirm } from '../features/task';
import { errText } from '../features/error';
import { Empty, Icon, Kbd, pickTracks, Spinner, useExitFade, useGameClip } from '../ui';
import { isStill } from '../ui/still';
import { paletteItems, usePaletteIndex, type PaletteItem } from './CmdPalette.data';
import { look, openQuickInput, stopSpeech, useDesktopOff } from './desktopOps';
import { dailyOnAfter } from '../pages/settings/flip';
import { labelOf } from '../pages/settings/registry';
import { useDevMode } from './devMode';
import { navigate } from './nav';
import { pluginState, usePlugins, type PluginId } from './plugins';
import { pluginSaveChanges, switchRoute } from './switches';
import type { WireCapabilities } from '../pages/diag/wire';
import { toast } from './toast';
import type { PageRoute } from './types';
import styles from './CmdPalette.module.css';

async function quiet() {
  try {
    await put('/observation/quiet', quietBody(appNow() + 30 * 60_000));
    toast(i18next.t('shell:palette.quiet.done'));
  } catch (e) {
    toast(i18next.t('shell:palette.quiet.fail', { reason: errText(e) }), { severity: 'danger' });
  }
}

/** Same read as settings › 内核 「重新检测」, then land on that row. */
async function recheck(qc: QueryClient) {
  try {
    const view = fromRuntimePublic(await refreshRuntime(qc));
    const rt = view.runtimes.find((x) => x.id === view.selected);
    if (!rt) toast(i18next.t('shell:palette.recheck.noEngine'), { severity: 'danger' });
    else if (rt.authenticated === false) toast(i18next.t('shell:palette.recheck.notSignedIn', { name: rt.name }), { severity: 'warning' });
    else if (!view.ready) {
      const why = view.error ? (RUNTIME_ERROR[view.error] ?? RUNTIME_ERROR_UNKNOWN).label : null;
      toast(why ? i18next.t('shell:palette.recheck.notReadyWhy', { name: rt.name, why }) : i18next.t('shell:palette.recheck.notReady', { name: rt.name }), { severity: 'warning' });
    } else toast(i18next.t('shell:palette.recheck.ready', { name: rt.name }), { severity: 'success' });
  } catch (e) {
    toast(i18next.t('shell:palette.recheck.fail', { reason: errText(e) }), { severity: 'danger' });
  }
  navigate({ page: 'settings', group: 'kernel', item: 'kcur' });
}

/** The values 功能's card switch saves for a plug-in and the prerequisites `withIds` turned on with it; only 「AI 对话」 needs the
 *  kernel: the saved one, else the one agentd runs, else Pi. */
async function pluginChanges(qc: QueryClient, id: PluginId, on: boolean, withIds: readonly PluginId[], savedKernel: SettingValue | undefined): Promise<Record<string, SettingValue>> {
  const kernel = ![id, ...withIds].includes('light_ai')
    ? 'pi'
    : savedKernel != null
      ? String(savedKernel)
      : await qc.fetchQuery({ queryKey: RUNTIME_KEY, queryFn: () => get<WireRuntimePublic>('/character/runtime'), staleTime: 30_000 }).then((r) => r.backend, () => 'pi');
  const pi = kernel === 'pi';
  return Object.assign(pluginSaveChanges(id, on, pi), ...withIds.map((p) => pluginSaveChanges(p, true, pi)));
}

/** 开启 / 关闭 a plug-in: saved to config.json as its card on 功能 saves it; agentd runs it after its restart, offered in the notice
 *  unless the host restarts it on its own. 语音 where agentd says it would be slow goes to its card instead, which asks first. */
async function flipPlugin(qc: QueryClient, id: PluginId, on: boolean, withIds: readonly PluginId[], savedKernel: SettingValue | undefined) {
  const bridge = getBridge();
  const name = i18next.t(`plugins:${id}`);
  try {
    if (on && [id, ...withIds].includes('voice')) {
      const slow = await get<WireCapabilities>('/capabilities?voice_speed=1').then((c) => c.voice_slow === true, () => false);
      if (slow) {
        navigate(switchRoute('voice'));
        return;
      }
    }
    const r = await bridge.settings.save(await pluginChanges(qc, id, on, withIds, savedKernel));
    if (r.error) {
      toast(i18next.t('shell:palette.plugin.fail', { name, reason: saveRefused(r.error) }), { severity: 'danger' });
      return;
    }
    if (id === 'daily_brief' && on) dailyOnAfter(Promise.resolve(true), { notify: ({ message, ...opts }) => toast(message, opts) });
    if (r.notApplied.length) {
      toast(i18next.t('settings:model.savedNeedsRestart', { list: r.notApplied.map(labelOf).join(i18next.t('settings:listSep')) }), { severity: 'warning' });
      return;
    }
    toast(
      i18next.t(on ? 'shell:palette.plugin.turnedOn' : 'shell:palette.plugin.turnedOff', { name }),
      r.restart === 'backend'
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
    toast(i18next.t('shell:palette.plugin.fail', { name, reason: errText(e) }), { severity: 'danger' });
  }
}

/** 重新首次设置 from 设置 › 关于, without its confirm: ⌘K's pick, or the help panel's, is the ask. */
export async function onboarding() {
  try {
    await getBridge().app.action('open_onboarding');
    toast(i18next.t('settingsGroups:about.onboarding.done'));
  } catch {
    toast(i18next.t('settingsGroups:about.onboarding.unsupported'), { severity: 'warning' });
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
    toast(i18next.t('shell:palette.stopTask.fail', { reason: errText(e) }), { severity: 'danger' });
  }
}

/** The name of an index path that did not answer. */
function missingLabel(path: string): string {
  if (path === '/agent/tasks') return i18next.t('shell:palette.missingSource.agentTasks');
  if (path === '/tasks') return i18next.t('shell:palette.missingSource.operatorTasks');
  if (path === '/memory') return i18next.t('common:nav.memory');
  if (path === '/sessions') return i18next.t('plugins:coding_sessions');
  return i18next.t('shell:palette.missingSource.other');
}

const optionId = (i: number) => `ef-cmd-opt-${i}`;

/** popupIn: the veil darkens, then the panel shows; popupOut fades the whole popup. */
const PALETTE_IN = pickTracks(gameClips.popupIn, ['blur', 'body']);
const PALETTE_OUT = pickTracks(gameClips.popupOut, ['popup']);

/** Light paper panel over a darkened, blurred veil; a press on the veil closes it. */
function Popup({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  useGameClip(PALETTE_IN, root, { autoplay: !isStill() });
  useExitFade(root, PALETTE_OUT);
  return (
    <div ref={root} className={styles.scrim} data-g="popup">
      <span className={styles.veil} data-g="blur" data-part="veil" aria-hidden="true" onMouseDown={onClose} />
      {/* The panel is light paper in both themes, so its content reads light-theme tokens. */}
      <div className={styles.panel} role="dialog" aria-label={label} data-theme="light" data-g="body">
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
  const kernel = useRuntimePublic({ select: (r) => r.backend }).data;
  const qc = useQueryClient();
  const hits = paletteItems(query, routes, data.data, off, keys, plugins, { dev, saved: saved ? pluginState(saved as Record<string, SettingValue | undefined>) : null, pi: (kernel ?? 'pi') === 'pi' });
  // By key: rows the index read adds later do not move the selection off the row picked.
  const sel = Math.max(0, hits.findIndex((h) => h.key === selKey));
  const searching = query.trim() !== '';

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
    else if (r.kind === 'plugin') void flipPlugin(qc, r.id, r.on, r.with, saved?.kernel as SettingValue | undefined);
    else if (r.kind === 'onboarding') void onboarding();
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
      const hit = hits[sel];
      if (hit) run(hit);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  if (stopping) {
    return (
      <StopConfirm
        open
        target={stopping.title}
        resume={resumeOf([stopping])}
        onCancel={onClose}
        onConfirm={() => {
          onClose();
          void stopTask(stopping);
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
          autoFocus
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
        {hits.length === 0 && (searching && data.isPending ? <p className={styles.empty}><Spinner label={t('palette.loading')} /> {t('palette.loadingIndex')}</p> : <Empty inline title={t('palette.empty')} />)}
        {hits.map((h, i) => (
          <Fragment key={h.key}>
            {h.group !== hits[i - 1]?.group && (
              <div className={styles.group} data-group={h.group}>
                {h.group}
                <span className={styles.count}>[{hits.filter((x) => x.group === h.group).length}]</span>
              </div>
            )}
            {/* The selected row is the wiki's dark plate, so its content reads dark-theme tokens. */}
            <button
              type="button"
              role="option"
              id={optionId(i)}
              aria-selected={i === sel}
              aria-disabled={h.run.kind === 'off' || undefined}
              data-theme={i === sel ? 'dark' : undefined}
              className={styles.option}
              onMouseEnter={() => setSelKey(h.key)}
              onClick={() => run(h)}
            >
              {(h.key.startsWith('page-') || h.key.startsWith('place-')) && (
                <span className={styles.icon} aria-hidden="true">
                  {h.icon && <Icon name={h.icon} size={16} />}
                </span>
              )}
              <span className={styles.label}>{h.label}</span>
              {h.hint && <span className={styles.hint}>{h.hint}</span>}
              <span className={styles.keys}>{h.shortcut && <Kbd>{keyText(h.shortcut)}</Kbd>}</span>
            </button>
          </Fragment>
        ))}
        {searching && data.data && data.data.missing.length > 0 && (
          <Empty inline title={t('palette.missing', { sources: [...new Set(data.data.missing.map(missingLabel))].join(t('listSep')) })} />
        )}
      </div>
      <div className={styles.foot}>
        <Kbd
          variant="bar"
          items={[
            { keys: ['↑', '↓'], label: t('palette.select') },
            { keys: ['↩'], label: t('common:actions.open') },
            { keys: ['Esc'], label: t('common:actions.close') },
          ]}
        />
      </div>
    </Popup>
  );
}
