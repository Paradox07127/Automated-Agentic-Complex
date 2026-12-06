import { useCallback, useEffect, useRef, useState } from 'react';
import { getBridge } from '../../../bridge';
import { installComponent, readComponents, refreshComponents, removeComponent } from '../../../bridge/agentd';
import type { ComponentInUse, WireComponentEntry, WireComponentJob, WireComponents } from '../../../bridge/components';
import { Btn } from '../../../ui';
import { LoadBar } from '../../../ui/game';
import { useSettings } from '../ctx';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import styles from './Components.module.css';

const RUNNING: Readonly<Record<string, string>> = { downloading: '下载中', verifying: '校验中', installing: '安装中' };
const POLL_MS = 1000;
const MB = 1024 ** 2;

const JOB_REASON: Readonly<Record<string, string>> = {
  disk_space: '磁盘空间不足', download: '下载失败', sha256: '校验不符', archive: '压缩包损坏', tree: '文件不符', io: '读写失败',
};
const BROKEN_REASON: Readonly<Record<string, string>> = { missing: '文件缺失', manifest: '清单无法读取' };
const INDEX_REASON: Readonly<Record<string, string>> = { fetch: '无法连接', document: '格式不符' };
const reasonText = (table: Readonly<Record<string, string>>, reason: string) =>
  table[reason] ?? (reason.startsWith('manifest:') ? `清单不符（${reason.slice(9)}）` : reason.startsWith('entry:') ? `条目不符（${reason.slice(6)}）` : reason);

/** Dotted versions compared number by number; a missing part is 0. */
export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

export type ComponentAction = { kind: 'install' | 'update'; version: string } | { kind: 'remove' };

export interface ComponentRow {
  id: string;
  title: string;
  /** The version in use, else the store's, else the one offered. */
  version: string | null;
  bytes: number | null;
  action: ComponentAction | null;
  /** A job still running. */
  job: WireComponentJob | null;
  /** A failed install, a broken store copy or a revoked entry; `bad` for the first two. */
  note: { text: string; bad: boolean } | null;
}

/** The components the shell can take from the store, named when the index does not name them. */
const NAMES: Readonly<Record<string, string>> = { 'harness.pi': 'Pi 运行时', 'voice.gsv': 'GPT-SoVITS 引擎' };

/** One row per id of `components.list`, the index and the store, in that order. */
export function componentRows(used: readonly ComponentInUse[], body: WireComponents | null): ComponentRow[] {
  const available = body?.available ?? [], installed = body?.store.installed ?? [], jobs = body?.jobs ?? [];
  const ids = [...new Set([...used.map((c) => c.id), ...available.map((e) => e.id), ...installed.map((c) => c.id)])];
  return ids.map((id) => {
    const inUse = used.find((c) => c.id === id) ?? null;
    const stored = installed.find((c) => c.id === id) ?? null;
    const entries = available.filter((e) => e.id === id);
    const offer = entries.filter((e) => e.installable).sort((a, b) => compareVersions(b.version, a.version))[0] ?? null;
    const revoked = offer === null ? entries.find((e) => e.revoked !== null) ?? null : null;
    const job = jobs.find((j) => j.id === id) ?? null;
    const current = inUse?.version ?? stored?.version ?? null;
    let action: ComponentAction | null = null;
    if (offer !== null && current !== null && compareVersions(offer.version, current) > 0) action = { kind: 'update', version: offer.version };
    else if (stored !== null || inUse?.source === 'store') action = { kind: 'remove' };
    else if (offer !== null && current === null) action = { kind: 'install', version: offer.version };
    const note = job?.state === 'failed' ? { text: `安装失败：${reasonText(JOB_REASON, job.reason ?? '')}`, bad: true }
      : stored?.broken ? { text: `已损坏：${reasonText(BROKEN_REASON, stored.broken)}`, bad: true }
      : revoked ? { text: `已撤下：${revoked.revoked}`, bad: false }
      : null;
    const named: WireComponentEntry | null = offer ?? entries[0] ?? null;
    return {
      id, title: named?.title ?? NAMES[id] ?? id, version: current ?? offer?.version ?? named?.version ?? null,
      bytes: inUse?.bytes ?? stored?.bytes ?? offer?.bytes ?? null, action,
      job: job !== null && Object.hasOwn(RUNNING, job.state) ? job : null, note,
    };
  });
}

/** The head's index state; null before GET /components answers. */
export function indexText(body: WireComponents | null): string {
  if (body === null) return '读取中';
  const { index } = body;
  if (!index.url_set) return '未配置';
  if (index.state === 'failed') return `读取失败：${reasonText(INDEX_REASON, index.reason ?? '')}`;
  if (index.state === 'loading') return '读取中';
  if (index.state === 'ready' && index.at !== null) {
    const at = new Date(index.at);
    return `已更新 ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  }
  return '未读取';
}

const VERB = { install: '安装', update: '更新', remove: '移除' } as const;

/** The built-in voice engine: shown on the voice card under GPT-SoVITS 接口's 应用内置, not in 组件. */
export const VOICE_ENGINE = 'voice.gsv';

/** What the running backend does not launch with yet: a done install of a version the shell does not use, and a store copy the
 *  shell uses that the store no longer holds; one key each. */
function unlaunched(used: readonly ComponentInUse[], body: WireComponents): string[] {
  const installs = body.jobs.filter((j) => j.state === 'done' && !used.some((c) => c.id === j.id && c.version === j.version)).map((j) => `${j.id}@${j.version}`);
  const removals = used.filter((c) => c.source === 'store' && !body.store.installed.some((s) => s.id === c.id)).map((c) => `-${c.id}@${c.version}`);
  return [...installs, ...removals];
}

/**
 * The components the shell runs with, merged with agentd's catalog and store. GET /components is read on mount, after
 * each action and every second while a job runs. Once no job runs, a finished install or a removal the shell does not launch
 * with yet restarts the backend once, so its next launch resolves the new composition. One per page: 组件 and the voice card share it.
 */
export function useComponents() {
  const { model } = useSettings();
  const [used, setUsed] = useState<ComponentInUse[] | null>(null);
  const [body, setBody] = useState<WireComponents | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  /** The changes a restart was already asked for. */
  const restarted = useRef(new Set<string>());
  // The model changes with each render; the reads below stay the same across them.
  const notify = useRef(model.notify);
  notify.current = model.notify;

  const readUsed = useCallback(() => void getBridge().components.list().then(setUsed, () => {}), []);
  const take = useCallback((next: WireComponents) => {
    setBody(next);
    setFailed(false);
  }, []);
  const read = useCallback(() => readComponents().then(take, () => setFailed(true)), [take]);
  // An index that is set but was never fetched is fetched on opening and in a restarted backend.
  const load = useCallback(
    () => void readComponents().then((b) => (b.index.url_set && b.index.state === 'absent' ? refreshComponents() : b)).then(take, () => setFailed(true)),
    [take],
  );
  const restart = useCallback(() => {
    void getBridge().supervisor.restart('agentd').then(
      () => {
        readUsed();
        load();
      },
      () => notify.current({ message: '未能重启后台服务', severity: 'danger', persistent: true }),
    );
  }, [readUsed, load]);

  useEffect(() => {
    readUsed();
    load();
  }, [readUsed, load]);
  const running = body?.jobs.some((j) => Object.hasOwn(RUNNING, j.state)) ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void read(), POLL_MS);
    return () => clearInterval(timer);
  }, [running, read]);
  // Install jobs run inside the backend, so a restart waits for the last one.
  useEffect(() => {
    if (used === null || body === null || running) return;
    const fresh = unlaunched(used, body).filter((k) => !restarted.current.has(k));
    if (fresh.length === 0) return;
    fresh.forEach((k) => restarted.current.add(k));
    restart();
  }, [used, body, running, restart]);

  const act = async (what: string, call: () => Promise<WireComponents>) => {
    setBusy(what);
    try {
      take(await call());
    } catch (e) {
      model.notify({ message: `未能${what}：${e instanceof Error ? e.message : String(e)}`, severity: 'danger', persistent: true });
    }
    setBusy(null);
  };

  return { rows: componentRows(used ?? [], body), body, failed, busy, act };
}

export type Components = ReturnType<typeof useComponents>;

/** A download's bar and whole percent. */
export function Progress({ pct, label }: { pct: number; label: string }) {
  return (
    <span className={styles.progress}>
      <LoadBar fraction={pct / 100} variant="port" label={label} />
      <span className={styles.pct}>{pct}%</span>
    </span>
  );
}

/** One component's row: its version and size, then its progress, or 安装, 更新 or 移除. */
export function ComponentLine({ c, row, info }: { c: Components; row: ComponentRow; info?: string }) {
  const { ro } = useSettings();
  const what = row.action && `${VERB[row.action.kind]}${row.title}`;
  const pct = row.job?.state === 'downloading' && row.job.fraction !== null ? Math.round(row.job.fraction * 100) : null;
  return (
    <SetRow
      id={`comp_${row.id}`}
      title={row.title}
      desc={row.note?.text}
      descTone={row.note ? (row.note.bad ? 'bad' : 'attention') : undefined}
      info={info}
      control={
        <span className={styles.ctl}>
          <span className={styles.meta}>
            {row.version && <span>{row.version}</span>}
            {row.bytes !== null && <span>{Math.max(1, Math.round(row.bytes / MB))} MB</span>}
          </span>
          {row.job ? (
            pct !== null ? (
              <Progress pct={pct} label={`${row.title} 下载进度`} />
            ) : (
              <span className={styles.job}>{RUNNING[row.job.state]}</span>
            )
          ) : row.action && what ? (
            <Btn
              size="sm"
              variant={row.action.kind === 'remove' ? 'danger' : 'ghost'}
              label={what}
              loading={c.busy === what}
              disabled={ro || c.busy !== null}
              disabledReason="当前不可操作"
              onClick={() => {
                const action = row.action!;
                if (action.kind === 'remove') void c.act(what, () => removeComponent(row.id));
                else void c.act(what, () => installComponent(row.id, action.version));
              }}
            >
              {VERB[row.action.kind]}
            </Btn>
          ) : null}
        </span>
      }
    />
  );
}

/** 组件: every component but the voice engine, with the index state and 刷新 on the head while an index is set and published,
 *  or after a failed read. */
export function ComponentsSection({ c }: { c: Components }) {
  const { ro } = useSettings();
  const index = c.body?.index;
  const catalog = c.failed || (index !== undefined && index.url_set && index.reason !== 'unpublished');
  return (
    <SetSection
      title="组件"
      right={
        catalog && (
        <span className={styles.head}>
          <span className={styles.state} data-bad={c.failed || c.body?.index.state === 'failed' || undefined}>{c.failed ? '读取失败' : indexText(c.body)}</span>
          <Btn
            size="sm"
            icon="refresh"
            loading={c.busy === '刷新'}
            disabled={ro || c.busy !== null}
            disabledReason="当前不可操作"
            onClick={() => void c.act('刷新', refreshComponents)}
          >
            刷新
          </Btn>
        </span>
        )
      }
    >
      {c.rows.filter((row) => row.id !== VOICE_ENGINE).map((row) => <ComponentLine key={row.id} c={c} row={row} />)}
    </SetSection>
  );
}
