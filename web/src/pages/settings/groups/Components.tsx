import { useCallback, useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { useTranslation } from 'react-i18next';
import i18next, { tKey } from '../../../i18n';
import { getBridge } from '../../../bridge';
import { formatClock } from '../../../../../protocol/ui-bridge/time.mts';
import { AgentdCallError, get, post } from '../../../bridge/agentd';
import { CARD_TABLE, type ComponentInUse, MOCAP_SERVICE, type WireComponentEntry, type WireComponentJob, type WireComponents } from '../../../bridge/components';
import { mocapNeedsText } from '../../../bridge/platformText';
import { Btn } from '../../../ui';
import { LoadBar } from '../../../ui/game';
import { failure } from '../api';
import { useSettings } from '../ctx';
import type { ConfirmSpec } from '../model';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import styles from './Components.module.css';
import { LoadPanel } from '../../../features/usage/ComponentsLoad';

type Running = 'downloading' | 'verifying' | 'installing';
export const RUNNING: ReadonlySet<string> = new Set<Running>(['downloading', 'verifying', 'installing']);
export const POLL_MS = 1000;
const MB = 1024 ** 2;
export const sizeText = (bytes: number) => (bytes < 1000 * MB ? `${Math.max(1, Math.round(bytes / MB))} MB` : `${(bytes / 1024 ** 3).toFixed(1)} GB`);

/** A reason's words; `info`, for the row's ⓘ, keeps what the words leave out. */
interface Reason { text: string; info?: string }
export const reasonText = (of: 'jobReason' | 'brokenReason' | 'indexReason', reason: string): Reason => {
  const own = `settingsGroups:components.${of}.${reason}`;
  if (/^\w+$/.test(reason) && i18next.exists(own)) return { text: tKey(own) };
  if (reason.startsWith('manifest:')) return { text: i18next.t('settingsGroups:components.manifestMismatch', { detail: reason.slice(9) }) };
  if (reason.startsWith('entry:')) return { text: i18next.t('settingsGroups:components.entryMismatch', { detail: reason.slice(6) }) };
  // store.py: `error:` and the class of an exception the install did not expect.
  const text = reason.startsWith('error:') ? i18next.t('settingsGroups:components.jobReason.error') : i18next.t('settingsGroups:components.reasonUnknown');
  return { text, info: i18next.t('settingsGroups:components.reasonInfo', { detail: reason.replace(/^error:/, '') }) };
};

function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

type ComponentAction = { kind: 'install' | 'update'; version: string } | { kind: 'remove' };

interface ComponentRow {
  id: string;
  title: string;
  version: string | null;
  bytes: number | null;
  offered: WireComponentEntry | null;
  action: ComponentAction | null;
  job: WireComponentJob | null;
  /** A failed install, a broken store copy or a revoked entry; `bad` for the first two. */
  note: { text: string; bad: boolean; info?: string } | null;
}

/** The built-in voice engine: also shown on the voice card, under GPT-SoVITS 接口's 应用内置. */
export const VOICE_ENGINE = 'voice.gsv';

/** The components named in the page's language; the index's title names the rest. */
const NAMES: Readonly<Record<string, 'harnessPi' | 'voiceGsv' | 'serviceMocap' | 'cardTable'>> = { 'harness.pi': 'harnessPi', [VOICE_ENGINE]: 'voiceGsv', [MOCAP_SERVICE]: 'serviceMocap', [CARD_TABLE]: 'cardTable' };
export const nameOf = (id: string) => (Object.hasOwn(NAMES, id) ? i18next.t(`settingsGroups:components.names.${NAMES[id]!}`) : undefined);

/** The newest version of `id` this computer can install. */
export const offerOf = (body: WireComponents | null, id: string): WireComponentEntry | null =>
  body?.available.filter((e) => e.id === id && e.installable).sort((a, b) => compareVersions(b.version, a.version))[0] ?? null;

/** One row per id of `components.list`, the index and the store, in that order. */
function componentRows(used: readonly ComponentInUse[], body: WireComponents | null): ComponentRow[] {
  const available = body?.available ?? [], installed = body?.store.installed ?? [], jobs = body?.jobs ?? [];
  const ids = [...new Set([...used.map((c) => c.id), ...available.map((e) => e.id), ...installed.map((c) => c.id)])];
  return ids.map((id) => {
    const inUse = used.find((c) => c.id === id) ?? null;
    const stored = installed.find((c) => c.id === id) ?? null;
    const entries = available.filter((e) => e.id === id);
    const offer = offerOf(body, id);
    const revoked = offer === null ? entries.find((e) => e.revoked !== null) ?? null : null;
    const job = jobs.find((j) => j.id === id) ?? null;
    const current = inUse?.version ?? stored?.version ?? null;
    let action: ComponentAction | null = null;
    if (offer !== null && current !== null && compareVersions(offer.version, current) > 0) action = { kind: 'update', version: offer.version };
    else if (stored !== null || inUse?.source === 'store') action = { kind: 'remove' };
    else if (offer !== null && current === null) action = { kind: 'install', version: offer.version };
    const failed = job?.state === 'failed' ? reasonText('jobReason', job.reason ?? '') : null;
    const broken = stored?.broken ? reasonText('brokenReason', stored.broken) : null;
    const note = failed ? { text: i18next.t('settingsGroups:components.installFailed', { reason: failed.text }), bad: true, info: failed.info }
      : broken ? { text: i18next.t('settingsGroups:components.broken', { reason: broken.text }), bad: true, info: broken.info }
      : revoked ? { text: i18next.t('settingsGroups:components.revoked', { reason: String(revoked.revoked) }), bad: false }
      : null;
    const named: WireComponentEntry | null = offer ?? entries[0] ?? null;
    return {
      id, title: nameOf(id) ?? named?.title ?? id, version: current ?? offer?.version ?? named?.version ?? null,
      bytes: inUse?.bytes ?? stored?.bytes ?? offer?.bytes ?? null, offered: offer, action,
      job: job !== null && RUNNING.has(job.state) ? job : null, note,
    };
  });
}

function indexText(body: WireComponents | null): string {
  if (body === null) return i18next.t('settingsGroups:components.index.reading');
  const { index } = body;
  if (!index.url_set) return i18next.t('settingsGroups:components.index.notSetUp');
  if (index.state === 'failed') return i18next.t('settingsGroups:components.index.failed', { reason: reasonText('indexReason', index.reason ?? '').text });
  if (index.state === 'loading') return i18next.t('settingsGroups:components.index.reading');
  if (index.state === 'ready' && index.at !== null) {
    return i18next.t('settingsGroups:components.index.updatedAt', { time: formatClock(Date.parse(index.at)) });
  }
  return i18next.t('settingsGroups:shared.unread');
}

/** `used`: what the shell launches with, undefined until read, null outside a packaged app; `body`: agentd's last answer. One for the
 *  window: `used` beside an older `body` would read as a removed component, and restart the backend. */
const useInUse = create<{ used: ComponentInUse[] | null | undefined; body: WireComponents | null }>(() => ({ used: undefined, body: null }));
export const takeBody = (body: WireComponents) => (useInUse.setState({ body }), body);
export async function readInUse(): Promise<ComponentInUse[] | null> {
  const used = await getBridge().components.list();
  useInUse.setState({ used });
  return used;
}

/** Whether the packaged app has no copy of `id`. */
export function useMissing(id: string | null): boolean {
  useEffect(() => void readInUse(), []);
  return useInUse((s) => id !== null && s.used != null && !s.used.some((c) => c.id === id));
}

/** The first uses this window is on (firstUse.tsx), by component: `job` null while the index is read, `note` why there is none, `final` when another read cannot change it. */
export interface FirstUse { job: WireComponentJob | null; note?: string; final?: boolean }
export const useFirstUses = create<Record<string, FirstUse>>(() => ({}));
export const setFirstUse = (id: string, at: FirstUse | null) =>
  useFirstUses.setState(({ [id]: _old, ...rest }) => (at ? { ...rest, [id]: at } : rest), true);

/** What the running backend does not launch with yet: a new install, or a store copy the store no longer holds; one key each. */
function unlaunched(used: readonly ComponentInUse[], body: WireComponents): string[] {
  const installs = body.jobs.filter((j) => j.state === 'done' && j.id !== MOCAP_SERVICE && !used.some((c) => c.id === j.id && c.version === j.version)).map((j) => `${j.id}@${j.version}`);
  const removals = used.filter((c) => c.source === 'store' && !body.store.installed.some((s) => s.id === c.id)).map((c) => `-${c.id}@${c.version}`);
  return [...installs, ...removals];
}

/** The shell's components merged with agentd's catalog; once no job runs, a change it does not launch with yet restarts the backend once. One per page. */
export function useComponents({ enabled = true }: { enabled?: boolean } = {}) {
  const { t } = useTranslation('settingsGroups');
  const { model, diag } = useSettings();
  const { used, body } = useInUse();
  const uses = useFirstUses();
  const [failed, setFailed] = useState(false);
  /** This page's own first read is in: what another page left in the window may be from before a restart. */
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const restarted = useRef(new Set<string>());
  // The model changes with each render; the reads below stay the same across them.
  const restartBackend = useRef(model.restartBackend);
  restartBackend.current = model.restartBackend;

  const take = useCallback((next: WireComponents) => {
    takeBody(next);
    setFailed(false);
  }, []);
  const read = useCallback(() => get<WireComponents>('/components').then(take, () => setFailed(true)), [take]);
  // An index that is set but was never fetched is fetched on opening and in a restarted backend.
  const load = useCallback(async () => {
    const used = await getBridge().components.list();
    try {
      const first = await get<WireComponents>('/components');
      take(first.index.url_set && first.index.state === 'absent' ? await post<WireComponents>('/components/refresh') : first);
      setLoaded(true);
    } catch {
      setFailed(true);
    }
    useInUse.setState({ used });
  }, [take]);
  const restart = useCallback(() => {
    void restartBackend.current().then((ok) => {
      if (ok) void load();
    });
  }, [load]);

  // The shell answers a restart before the new backend is up, so a newer backend's start reads again.
  useEffect(() => {
    if (!enabled) return;
    void load();
  }, [enabled, diag.agentdStartedAt, load]);
  const running = body?.jobs.some((j) => RUNNING.has(j.state)) ?? false;
  useEffect(() => {
    if (!enabled || !running) return;
    const timer = setInterval(() => void read(), POLL_MS);
    return () => clearInterval(timer);
  }, [enabled, running, read]);
  // Install jobs run inside the backend, so a restart waits for the last one; a first use saves its choice and restarts by itself.
  useEffect(() => {
    if (!enabled || !loaded || !used || body === null || running || Object.values(uses).some((u) => u.job)) return;
    const fresh = unlaunched(used, body).filter((k) => !restarted.current.has(k));
    if (fresh.length === 0) return;
    fresh.forEach((k) => restarted.current.add(k));
    restart();
  }, [enabled, loaded, used, body, running, uses, restart]);

  const act = async (what: string, call: () => Promise<WireComponents>) => {
    setBusy(what);
    try {
      take(await call());
    } catch (e) {
      model.notify({ message: t('components.actFailed', { what, error: failure(e).text }), severity: 'danger', persistent: true });
    }
    setBusy(null);
  };
  const cancel = (what: string, row: ComponentRow) =>
    act(what, () =>
      post<WireComponents>('/components/cancel', { id: row.id }).then(
        (b) => {
          setFirstUse(row.id, null);
          model.notify({ message: t('components.canceled', { title: row.title }) });
          return b;
        },
        // The install ended first: its row says how.
        (e: unknown) => {
          if (!(e instanceof AgentdCallError && e.code === 'not_running')) throw e;
          return get<WireComponents>('/components');
        },
      ),
    );

  return { rows: componentRows(used ?? [], body), body, failed, busy, act, cancel };
}

export type Components = ReturnType<typeof useComponents>;

export function Progress({ pct, label }: { pct: number; label: string }) {
  return (
    <span className={styles.progress}>
      <LoadBar fraction={pct / 100} variant="port" label={label} />
      <span className={styles.pct}>{pct}%</span>
    </span>
  );
}

/** A running install: how far it is, and 取消. */
export function JobCtl({ job, title, onCancel, busy = false, disabled = false }: { job: WireComponentJob; title: string; onCancel: () => void; busy?: boolean; disabled?: boolean }) {
  const { t } = useTranslation('settingsGroups');
  return (
    <>
      {job.state === 'downloading' && job.fraction !== null ? (
        <Progress pct={Math.round(job.fraction * 100)} label={t('components.progress', { title })} />
      ) : (
        <span className={styles.job}>{t(`components.running.${job.state as Running}`)}</span>
      )}
      <Btn size="sm" variant="ghost" label={t('components.action.cancel', { title })} loading={busy} disabled={disabled} disabledReason={t('shared.cantOperate')} onClick={onCancel}>
        {i18next.t('common:actions.cancel')}
      </Btn>
    </>
  );
}

/** One component's row: its version and size, then its progress and 取消, or 安装, 更新 or 移除. `confirm`: what an install or update asks first. */
export function ComponentLine({ c, row, info, confirm }: { c: Components; row: ComponentRow; info?: string; confirm?: (what: string, install: () => void) => ConfirmSpec }) {
  const { t } = useTranslation('settingsGroups');
  const { ro, model } = useSettings();
  const what = row.action && t(`components.action.${row.action.kind}`, { title: row.title });
  const cancel = t('components.action.cancel', { title: row.title });
  return (
    <SetRow
      id={`comp_${row.id}`}
      title={row.title}
      desc={row.note?.text}
      descTone={row.note ? (row.note.bad ? 'bad' : 'attention') : undefined}
      info={[info, row.note?.info].filter(Boolean).join(' ') || undefined}
      control={
        <span className={styles.ctl}>
          <span className={styles.meta}>
            {row.version && <span>{row.version}</span>}
            {row.bytes !== null && <span>{sizeText(row.bytes)}</span>}
          </span>
          {row.job ? (
            <JobCtl job={row.job} title={row.title} busy={c.busy === cancel} disabled={ro || c.busy !== null} onCancel={() => void c.cancel(cancel, row)} />
          ) : row.action && what ? (
            <Btn
              size="sm"
              variant={row.action.kind === 'remove' ? 'danger' : 'ghost'}
              label={what}
              loading={c.busy === what}
              disabled={ro || c.busy !== null}
              disabledReason={t('shared.cantOperate')}
              onClick={() => {
                const action = row.action!;
                if (action.kind === 'remove') void c.act(what, () => post<WireComponents>('/components/remove', { id: row.id }));
                else {
                  const install = () => void c.act(what, () => post<WireComponents>('/components/install', { id: row.id, version: action.version }));
                  if (confirm) model.ask(confirm(what, install));
                  else install();
                }
              }}
            >
              {t(`components.verb.${row.action.kind}`)}
            </Btn>
          ) : null}
        </span>
      }
    />
  );
}

/** The index has no built-in mocap service for this computer and none is installed, so 应用内置 cannot be installed here. */
export const noMocapVersion = (b: WireComponents) =>
  !b.available.some((e) => e.id === MOCAP_SERVICE) && !b.store.installed.some((c) => c.id === MOCAP_SERVICE) && (b.index.state === 'ready' || b.index.reason === 'unpublished');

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

/** The mocap service's row on its card. An install or update first lists what it downloads and needs; with nothing to install, why. */
export function MocapServiceLine({ c }: { c: Components }) {
  const { t } = useTranslation('settingsGroups');
  const row = c.rows.find((r) => r.id === MOCAP_SERVICE);
  if (row) {
    return (
      <ComponentLine
        c={c}
        row={row}
        confirm={(what, onConfirm) => ({
          title: t('components.mocap.title', { what }),
          list: [
            ...(row.offered !== null ? [t('components.mocap.size', { download: sizeText(row.offered.bytes), disk: sizeText(row.offered.installed_bytes) })] : []),
            mocapNeedsText(),
            t('components.mocap.place'),
            t('components.mocap.local'),
            t('components.mocap.licence'),
          ],
          confirmLabel: t('components.mocap.go'),
          onConfirm,
        })}
      />
    );
  }
  const state = c.body?.index.state;
  const reading = !c.failed && (c.body === null || state === 'loading');
  const none = state === 'ready' || c.body?.index.reason === 'unpublished';
  return (
    <SetRow
      id={`comp_${MOCAP_SERVICE}`}
      title={t('components.names.serviceMocap')}
      desc={c.failed ? t('components.readFailed') : none ? t('components.mocap.none') : indexText(c.body)}
      descTone={reading ? undefined : 'attention'}
      keepDesc
      control={<Refresh c={c} reading={reading} />}
    />
  );
}

/** 组件: every component but the mocap service. */
export function ComponentsSection({ c }: { c: Components }) {
  const { t } = useTranslation('settingsGroups');
  const index = c.body?.index;
  const catalog = c.failed || (index !== undefined && index.url_set && index.reason !== 'unpublished');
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
      {c.rows.filter((row) => row.id !== MOCAP_SERVICE).map((row) => <ComponentLine key={row.id} c={c} row={row} />)}
    </SetSection>
  );
}
