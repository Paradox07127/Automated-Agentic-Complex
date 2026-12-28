import { useCallback, useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { useTranslation } from 'react-i18next';
import i18next, { tKey } from '../../../i18n';
import { getBridge } from '../../../bridge';
import { shellPlatform } from '../../../bridge/platformText';
import { formatClock } from '../../../../../protocol/ui-bridge/time.mts';
import { get, post } from '../../../bridge/agentd';
import type { ComponentInUse } from '../../../bridge/components';
import { useRuntimeSnapshot } from '../../../data/runtimeSnapshot';
import { type AppService, CARD_TABLE, compareVersions, COMPONENT_PLATFORM, fits, isServiceComponent, MOTION_WEIGHTS, offerOf, refusal, RUNNING, SERVICE_COMPONENT, type StartInstalls, VOICE_ENGINE, type WireComponentEntry, type WireComponentJob, type WireComponents } from '../../../../../protocol/ui-bridge/components.mts';
import { Btn } from '../../../ui';
import { LoadBar } from '../../../ui/game';
import { failure } from '../api';
import { useSettings } from '../ctx';
import type { ConfirmSpec } from '../../../shell/feedback';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import styles from './Components.module.css';
import { LoadPanel } from '../../../features/usage/ComponentsLoad';
import { MotionModelDialog, MotionModelRows } from './MotionModel';

const NO_INSTALLS: StartInstalls = {};
type Running = 'downloading' | 'verifying' | 'installing';
const MB = 1024 ** 2;
export const sizeText = (bytes: number) => (bytes < 1000 * MB ? `${Math.max(1, Math.round(bytes / MB))} MB` : `${(bytes / 1024 ** 3).toFixed(1)} GB`);

/** A reason's words; `info`, for the row's ⓘ, keeps what the words leave out. */
interface Reason { text: string; info?: string }
export const reasonText = (of: 'jobReason' | 'brokenReason' | 'indexReason', reason: string): Reason => {
  const own = `settingsGroups:components.${of}.${reason}`;
  if (/^\w+$/.test(reason) && i18next.exists(own)) return { text: tKey(own) };
  if (reason.startsWith('revoked:')) return { text: i18next.t('settingsGroups:components.revoked', { reason: reason.slice(8) }) };
  if (reason.startsWith('manifest:')) return { text: i18next.t('settingsGroups:components.manifestMismatch', { detail: reason.slice(9) }) };
  // store.py: `error:` and the class of an exception the install did not expect.
  const text = reason.startsWith('error:') ? i18next.t('settingsGroups:components.jobReason.error') : i18next.t('settingsGroups:components.reasonUnknown');
  return { text, info: i18next.t('settingsGroups:components.reasonInfo', { detail: reason.replace(/^error:/, '') }) };
};

type ComponentAction = 'install' | 'update' | 'remove';

export interface ComponentRow {
  id: string;
  title: string;
  version: string | null;
  bytes: number | null;
  offered: WireComponentEntry | null;
  actions: ComponentAction[];
  job: WireComponentJob | null;
  /** A failed install, a broken store copy, one this app cannot use, or an entry it cannot or that is revoked; `bad` for the first two. */
  note: { text: string; bad: boolean; info?: string } | null;
  /** agentd's store has a whole copy that this app does not run with. */
  unfit: boolean;
}

/** The components named in the page's language; the index's title names the rest. */
const NAMES: Readonly<Record<string, 'harnessPi' | 'voiceGsv' | 'serviceMotion' | 'motionHymotion' | 'motionHymotionLite' | 'serviceMocap' | 'cardTable'>> = { 'harness.pi': 'harnessPi', [VOICE_ENGINE]: 'voiceGsv', [SERVICE_COMPONENT.motion]: 'serviceMotion', [MOTION_WEIGHTS.hymotion]: 'motionHymotion', [MOTION_WEIGHTS['hymotion-lite']]: 'motionHymotionLite', [SERVICE_COMPONENT.mocap]: 'serviceMocap', [CARD_TABLE]: 'cardTable' };
export const nameOf = (id: string) => (Object.hasOwn(NAMES, id) ? i18next.t(`settingsGroups:components.names.${NAMES[id]!}`) : undefined);

/** Pi's own version, without the number of the app's bundle of it (tools/release/harness_runtime.py `pi_bundle`). */
const shownVersion = (id: string, version: string) => (id === 'harness.pi' ? version.split('.').slice(0, 3).join('.') : version);

/** One row per id of `components.list`, the index and the store, in that order. */
function componentRows(launched: readonly ComponentInUse[] | null, body: WireComponents | null, installs: StartInstalls): ComponentRow[] {
  const used = launched ?? [], available = body?.available ?? [], installed = body?.store.installed ?? [], jobs = body?.jobs ?? [];
  const ids = [...new Set([...used.map((c) => c.id), ...available.map((e) => e.id), ...installed.map((c) => c.id)])];
  return ids.map((id) => {
    const inUse = used.find((c) => c.id === id) ?? null;
    const stored = installed.find((c) => c.id === id) ?? null;
    const entries = available.filter((e) => e.id === id);
    const offer = offerOf(body, id);
    const at = installs[id];
    const job = at && 'id' in at ? at : (jobs.find((j) => j.id === id) ?? null);
    const current = inUse?.version ?? stored?.version ?? null;
    // agentd runs a service's component straight from the store.
    const unfit = stored !== null && !stored.broken && !(job && RUNNING.has(job.state))
      && (isServiceComponent(id) ? !fits(id, stored.version) : launched !== null && inUse === null);
    const refused = body !== null && offer === null ? refusal(body, id) : null;
    // What the app launches with needs no other version.
    const why = refused === 'needs_app' && (inUse !== null || (stored !== null && !unfit)) ? null : refused;
    const bundled = inUse?.source === 'bundle';
    const actions: ComponentAction[] = [];
    if (offer) {
      if (!current || (stored?.broken && !bundled)) actions.push('install');
      else if (unfit ? offer.version !== current : compareVersions(offer.version, current) > 0) actions.push('update');
    }
    if (stored?.broken || (!actions.length && (stored || inUse?.source === 'store'))) actions.push('remove');
    const failed = job?.state === 'failed' ? reasonText('jobReason', job.reason ?? '') : null;
    const broken = stored?.broken ? reasonText('brokenReason', stored.broken) : null;
    const note = failed ? { text: i18next.t('settingsGroups:components.installFailed', { reason: failed.text }), bad: true, info: failed.info }
      : broken ? { text: i18next.t(bundled ? 'settingsGroups:components.brokenDownload' : 'settingsGroups:components.broken', { reason: broken.text }), bad: !bundled, info: broken.info }
      : why !== null ? { text: reasonText('indexReason', why).text, bad: false }
      : unfit ? { text: i18next.t('settingsGroups:components.outdated'), bad: false }
      : null;
    const named: WireComponentEntry | null = offer ?? entries[0] ?? null;
    return {
      id, title: nameOf(id) ?? named?.title ?? id, version: current ?? offer?.version ?? named?.version ?? null,
      bytes: inUse?.bytes ?? stored?.bytes ?? offer?.bytes ?? null, offered: offer, actions,
      job: job !== null && RUNNING.has(job.state) ? job : null, note, unfit,
    };
  });
}

function indexText(body: WireComponents | null): string {
  if (body === null) return i18next.t('settingsGroups:components.index.reading');
  const { index } = body;
  if (!index.url_set) return i18next.t('settingsGroups:components.index.notSetUp');
  if (index.reason === 'unpublished') return i18next.t('settingsGroups:components.firstUse.noVersion');
  if (index.state === 'failed') return i18next.t('settingsGroups:components.index.failed', { reason: reasonText('indexReason', index.reason ?? '').text });
  if (index.state === 'loading') return i18next.t('settingsGroups:components.index.reading');
  if (index.state === 'ready' && index.at !== null) {
    return i18next.t('settingsGroups:components.index.updatedAt', { time: formatClock(Date.parse(index.at)) });
  }
  return i18next.t('settingsGroups:shared.unread');
}

/** `used`: what the shell launches with, undefined until read, null outside a packaged app; `body`: agentd's last answer. One for the window. */
const useInUse = create<{ used: ComponentInUse[] | null | undefined; body: WireComponents | null }>(() => ({ used: undefined, body: null }));
export async function readInUse(): Promise<ComponentInUse[] | null> {
  const used = await getBridge().components.list();
  useInUse.setState({ used });
  return used;
}

/** Whether the packaged app has no copy of `id`. */
export function useMissing(id: string): boolean {
  useEffect(() => void readInUse(), []);
  return useInUse((s) => s.used != null && !s.used.some((c) => c.id === id));
}

/** The downloads the shell follows (firstUse.tsx), by component: `job` null while the index is read, `note` why there is none, `final` when another read cannot change it. */
export interface FirstUse { job: WireComponentJob | null; note?: string; final?: boolean }
export const useFirstUses = create<Record<string, FirstUse>>(() => ({}));
export const setFirstUse = (id: string, at: FirstUse | null) =>
  useFirstUses.setState(({ [id]: _old, ...rest }) => (at ? { ...rest, [id]: at } : rest), true);

/** Service cards and the pages that use them see only versions and withdrawals for this computer. */
async function readComponents(refreshIfAbsent = false): Promise<WireComponents> {
  let body = await get<WireComponents>('/components');
  if (refreshIfAbsent && body.index.url_set && body.index.state === 'absent') body = await post<WireComponents>('/components/refresh');
  const platform = COMPONENT_PLATFORM[shellPlatform()];
  return { ...body, available: body.available.filter((e) => !isServiceComponent(e.id) || e.platform === platform) };
}

/** The shell's components and downloads merged with agentd's catalog. One per page. */
export function useComponents({ enabled = true }: { enabled?: boolean } = {}) {
  const { t } = useTranslation('settingsGroups');
  const { model, diag } = useSettings();
  const { used, body } = useInUse();
  const installs = useRuntimeSnapshot()?.installs ?? NO_INSTALLS;
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  // An index that is set but was never fetched is fetched on opening and in a restarted backend.
  const load = useCallback(async () => {
    const used = await getBridge().components.list();
    try {
      useInUse.setState({ body: await readComponents(true) });
      setFailed(false);
    } catch {
      setFailed(true);
    }
    useInUse.setState({ used });
  }, []);
  // Read again when a download begins or ends, and when another agentd runs.
  const stage = Object.entries(installs).map(([id, at]) => `${id} ${at.state}`).join();
  useEffect(() => {
    if (enabled) void load();
  }, [enabled, diag.agentdStartedAt, stage, load]);

  const act = async (what: string, call: () => Promise<unknown>) => {
    setBusy(what);
    try {
      await call();
      await load();
    } catch (e) {
      model.notify({ message: t('components.actFailed', { what, error: failure(e).text }), severity: 'danger' });
    }
    setBusy(null);
  };
  const cancel = (what: string, row: ComponentRow) =>
    // False: the install ended first, and its row says how.
    act(what, async () => (await getBridge().components.cancel(row.id)) && model.notify({ message: t('components.canceled', { title: row.title }) }));

  return { rows: componentRows(used ?? null, body, installs), body, failed, busy, act, cancel };
}

export type Components = ReturnType<typeof useComponents>;

/** The changes of `done` a rate is taken over: the updater reports only every 5%. */
const RATE_CHANGES = 5;

/** Bytes a second over the last changes of `done`, falling while none comes; null before the second one. */
function useRate(done: number | null): number | null {
  const changes = useRef<{ at: number; done: number }[]>([]);
  const [, tick] = useState(0);
  const running = done !== null;
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [running]);
  useEffect(() => {
    if (done === null) return;
    changes.current = [...changes.current, { at: Date.now(), done }].slice(-RATE_CHANGES);
  }, [done]);
  const first = changes.current[0], last = changes.current.at(-1);
  if (!first || !last || last.done <= first.done) return null;
  return (last.done - first.done) / ((Date.now() - first.at) / 1000);
}

const rateText = (rate: number) => (rate < MB ? `${Math.round(rate / 1024)} KB/s` : `${(rate / MB).toFixed(1)} MB/s`);

/** `done`: the bytes that are here; without it no speed shows. */
export function Progress({ pct, label, done = null }: { pct: number; label: string; done?: number | null }) {
  const rate = useRate(done);
  return (
    <span className={styles.progress}>
      <LoadBar fraction={pct / 100} variant="port" label={label} />
      <span className={styles.pct}>{pct}%</span>
      {rate !== null && <span className={styles.rate}>{rateText(rate)}</span>}
    </span>
  );
}

/** A running install: how far it is, and 取消. */
export function JobCtl({ job, title, onCancel, busy = false, disabled = false }: { job: WireComponentJob; title: string; onCancel: () => void; busy?: boolean; disabled?: boolean }) {
  const { t } = useTranslation('settingsGroups');
  return (
    <>
      {job.state === 'downloading' && job.fraction !== null ? (
        <Progress pct={Math.round(job.fraction * 100)} label={t('components.progress', { title })} done={job.bytes && job.fraction * job.bytes} />
      ) : (
        <span className={styles.job}>{t(`components.running.${job.state as Running}`)}</span>
      )}
      <Btn size="sm" variant="ghost" label={t('components.action.cancel', { title })} loading={busy} disabled={disabled} disabledReason={t('shared.cantOperate')} onClick={onCancel}>
        {i18next.t('common:actions.cancel')}
      </Btn>
    </>
  );
}

/** One component's row: its version and size, then its progress and 取消, or 安装, 更新 or 移除. `confirm`: what an install or update asks first;
 *  `onInstall`: takes the place of 安装; `onRemove`: goes before a removal. */
export function ComponentLine({ c, row, info, confirm, onInstall, onRemove }: { c: Components; row: ComponentRow; info?: string; confirm?: (what: string, install: () => void) => ConfirmSpec; onInstall?: () => void; onRemove?: () => Promise<unknown> }) {
  const { t } = useTranslation('settingsGroups');
  const { ro, model } = useSettings();
  const cancel = t('components.action.cancel', { title: row.title });
  const action = (kind: ComponentAction) => {
    const what = t(`components.action.${kind}`, { title: row.title });
    const install = () => void c.act(what, () => getBridge().components.install(row.id, {}));
    return (
      <Btn
        key={kind}
        size="sm"
        variant={kind === 'remove' ? 'danger' : 'ghost'}
        label={what}
        loading={c.busy === what}
        disabled={ro || c.busy !== null}
        disabledReason={t('shared.cantOperate')}
        onClick={() => {
          if (kind === 'remove') void c.act(what, async () => (await onRemove?.(), getBridge().components.remove(row.id)));
          else if (kind === 'install' && onInstall) onInstall();
          else if (confirm) model.ask(confirm(what, install));
          else install();
        }}
      >
        {t(`components.verb.${kind}`)}
      </Btn>
    );
  };
  return (
    <SetRow
      id={`comp_${row.id}`}
      title={row.title}
      desc={row.note?.text}
      keepDesc={row.actions.length > 1}
      descTone={row.note ? (row.note.bad ? 'bad' : 'attention') : undefined}
      info={[info, row.note?.info].filter(Boolean).join(' ') || undefined}
      control={
        <span className={styles.ctl}>
          <span className={styles.meta}>
            {row.version && <span>{shownVersion(row.id, row.version)}</span>}
            {row.bytes !== null && <span>{sizeText(row.bytes)}</span>}
          </span>
          {row.job ? (
            <JobCtl job={row.job} title={row.title} busy={c.busy === cancel} disabled={ro || c.busy !== null} onCancel={() => void c.cancel(cancel, row)} />
          ) : row.actions.map(action)}
        </span>
      }
    />
  );
}

/** Built-in services use the installed payload even when its metadata cannot be read. */
export function serviceCopy(b: WireComponents, id: AppService): 'none' | 'old' | 'ok' {
  const copy = b.store.installed.find((c) => c.id === SERVICE_COMPONENT[id]);
  return !copy || copy.broken === 'missing' ? 'none' : fits(copy.id, copy.version) ? 'ok' : 'old';
}

/** The index has no built-in service `id` for this computer and none is installed, so 应用内置 cannot be installed here. */
export const noServiceVersion = (b: WireComponents, id: AppService) =>
  !b.available.some((e) => e.id === SERVICE_COMPONENT[id]) && serviceCopy(b, id) === 'none' && (b.index.state === 'ready' || b.index.reason === 'unpublished');

/** Whether service `id` is set up, for the pages that use it: `off` with 关闭, or with 应用内置 (`app`) and no component installed that this app runs with; `old`: the installed one needs an update; `unpublished`: none can be installed. */
export async function readServiceSetup(id: AppService): Promise<{ app: boolean; off: boolean; old?: boolean; unpublished: boolean }> {
  const { mode } = (await getBridge().services.read())[id];
  if (mode !== 'app') return { app: false, off: mode === 'off', unpublished: false };
  const b = await readComponents();
  const copy = serviceCopy(b, id);
  return { app: true, off: copy !== 'ok', old: copy === 'old', unpublished: noServiceVersion(b, id) };
}

function Refresh({ c, reading = false }: { c: Components; reading?: boolean }) {
  const { t } = useTranslation('settingsGroups');
  const { ro } = useSettings();
  const refresh = t('components.refresh');
  return (
    <Btn
      size="sm"
      icon="refresh"
      loading={reading || c.busy === refresh}
      disabled={ro || c.busy !== null}
      disabledReason={t('shared.cantOperate')}
      onClick={() => void c.act(refresh, () => post<WireComponents>('/components/refresh'))}
    >
      {refresh}
    </Btn>
  );
}

/** What an install of each lists after its size. */
export const SERVICE_NOTES = {
  motion: ['motion.needs', 'mocap.place', 'motion.local', 'motion.source', 'motion.licence'],
  mocap: ['mocap.needs', 'mocap.place', 'mocap.local', 'mocap.licence'],
} as const satisfies Record<AppService, readonly string[]>;

/** What an install or update of service `id`'s component downloads and needs. */
export const serviceNotes = (id: AppService, offered: WireComponentEntry | null): string[] => [
  ...(offered !== null ? [i18next.t('settingsGroups:components.mocap.size', { download: sizeText(offered.bytes), disk: sizeText(offered.installed_bytes) })] : []),
  ...SERVICE_NOTES[id].map((note) => i18next.t(`settingsGroups:components.${note}`)),
];

/** The row of service `id`'s component on its card. An install or update first lists what it downloads and needs; with nothing to install, why. */
export function ServiceComponentLine({ c, id }: { c: Components; id: AppService }) {
  const { t } = useTranslation('settingsGroups');
  const component = SERVICE_COMPONENT[id];
  const [picking, setPicking] = useState(false);
  const row = c.rows.find((r) => r.id === component);
  if (row) {
    const line = (
      <ComponentLine
        c={c}
        row={row}
        onInstall={id === 'motion' ? () => setPicking(true) : undefined}
        confirm={(what, onConfirm) => ({
          title: t('components.mocap.title', { what }),
          list: serviceNotes(id, row.offered),
          confirmLabel: t(`components.${id}.go`),
          onConfirm,
        })}
      />
    );
    if (id !== 'motion') return line;
    return (
      <>
        {line}
        <MotionModelRows c={c} base={row} onPick={() => setPicking(true)} />
        {picking && <MotionModelDialog c={c} base={row} onClose={() => setPicking(false)} />}
      </>
    );
  }
  const reading = !c.failed && (c.body === null || c.body.index.state === 'loading');
  const none = !c.failed && c.body && noServiceVersion(c.body, id);
  return (
    <SetRow
      id={`comp_${component}`}
      title={nameOf(component)!}
      desc={c.failed ? t('components.readFailed') : none ? t('components.firstUse.noVersion') : indexText(c.body)}
      info={none ? t(`components.${id}.none`) : undefined}
      descTone={reading ? undefined : 'attention'}
      keepDesc
      control={<Refresh c={c} reading={reading} />}
    />
  );
}

/** 组件: every component but the services'. */
export function ComponentsSection({ c }: { c: Components }) {
  const { t } = useTranslation('settingsGroups');
  const index = c.body?.index;
  const catalog = c.failed || (index !== undefined && index.url_set && (index.reason !== 'unpublished' || c.rows.some((row) => row.unfit)));
  return (
    <SetSection
      title={t('components.section')}
      right={
        catalog && (
          <span className={styles.head}>
            <span className={styles.state} data-bad={c.failed || c.body?.index.state === 'failed' || undefined}>{c.failed ? t('components.readFailed') : indexText(c.body)}</span>
            <Refresh c={c} />
          </span>
        )
      }
    >
      <LoadPanel />
      {c.rows.filter((row) => !isServiceComponent(row.id)).map((row) => <ComponentLine key={row.id} c={c} row={row} />)}
    </SetSection>
  );
}
