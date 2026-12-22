import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { AppInfo } from '../../bridge/protocol';
import { formatDuration, type Health, type VisualStateKey, type WireDiagState, type WireRuntimePublic } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { ttsText, voiceShort, voiceSource, voiceText } from '../../domain/voiceState';
import i18next from '../../i18n';
import { Btn, ErrBar, SecHead, Skel } from '../../ui';
import { Barcode, DeviceRow, ReadTick, type DeviceRowProps } from '../../ui/game';
import type { NavTarget } from '../overview/nav';
import { ErrorPanel } from './ErrorPanel';
import { STATE_TEXT } from './flow';
import { gateHolds, SPEAK_WHEN } from './GatePanel';
import { cpuParts, memParts } from './procText';
import { CAP_REASON, LIMITS, lampOf, levelOf, SERVICE_ROWS, type DiagIssue, type DiagProcess } from './status';
import { serviceTarget } from './useDiagActions';
import type { ServiceId } from '../../../../protocol/ui-bridge/shell.mts';
import styles from './Diag.module.css';

export type DiagTab = 'overview' | 'proc' | 'render' | 'flow' | 'state';

/** /capabilities items that land on the 角色内核 row; `voice` lands on the 语音 row, the rest go to the bar above. */
const KERNEL_CAPS = new Set(['generation', 'mouth', 'personal_agent']);

/** The last hour of the turn pipeline, for its run row. */
export interface FlowBrief {
  turns: number;
  fails: number;
  /** 「语音」失败 2 次: the node with most failures. */
  worst: { label: string; n: number } | null;
  approvals: number;
  /** Why /trace/turns could not be read, while nothing has been; null otherwise. */
  unread: string | null;
}

export interface OverviewProps {
  loading: boolean;
  health: Health | null;
  /** agentd is gone: the time of the last data (0 when nothing was read). */
  staleAt: number | null;
  /** agentd answered the re-read of `/diag/state` with an error: when `d` was read. */
  unreadAt: number | null;
  now: number;
  procs: DiagProcess[] | null;
  runtime: WireRuntimePublic | null;
  d: WireDiagState | null;
  issues: DiagIssue[];
  /** /capabilities could not be read: `issues` says nothing about the kernel. */
  capsUnread: boolean;
  screenOff: boolean;
  textOnly: boolean;
  fps: number | null;
  p95: number | null;
  /** Seconds of the last minute whose P95 frame time went over budget. */
  over: number;
  renderWhy: string;
  flow: FlowBrief;
  source: AppInfo | null;
  highlight: string | null;
  go: (to: NavTarget) => void;
  onTab: (tab: DiagTab) => void;
  onRestart: (target: 'agentd' | 'avatar') => void;
  onVoiceReset: () => void;
}

interface Row extends DeviceRowProps {
  key: string;
}

/** 总览：one row per part (lamp, word, reason, fix, where to look next), dependencies as a tree, then the pipeline and proactive speech in one line each, then the error records. */
export function Overview({ rows, ...p }: OverviewProps & { rows: ReturnType<typeof rowsOf> }) {
  const { t } = useTranslation(['diag', 'common']);
  if (p.loading)
    return (
      <div className={styles.view}>
        <SecHead title={t('overview.link')} micro="SERVICE DEVICE LINK" />
        <Skel rows={5} shape="cards" />
      </div>
    );
  const { link, run } = rows;
  const gone = p.staleAt != null;
  const others = p.issues.filter((i) => !KERNEL_CAPS.has(i.id) && i.id !== 'voice');
  return (
    <div className={styles.view}>
      {gone && (
        <ErrBar
          message={t('shared.agentdNotResponding')}
          staleAt={p.staleAt || undefined}
          extra={
            <>
              <Btn size="sm" go onClick={() => p.go({ page: 'diag', tab: 'logs', src: 'agentd' })}>
                {t('common:nav.logs')}
              </Btn>
              <RestartAgentd onClick={() => p.onRestart('agentd')} />
            </>
          }
        />
      )}
      {p.screenOff && (
        <ErrBar
          tone="warning"
          message={p.textOnly ? t('overview.screenOffTextOnly') : t('overview.screenOff')}
          extra={
            <Btn size="sm" onClick={() => p.go({ page: 'settings', group: 'privacy', item: 'screenRecording' })}>
              {t('common:actions.goToSettings')}
            </Btn>
          }
        />
      )}
      {others.map((i) => (
        <ErrBar
          key={i.id}
          tone="warning"
          message={`${i.title} │ ${i.detail}`}
          extra={
            i.to ? (
              <Btn size="sm" onClick={() => i.to && p.go(i.to)}>
                {t('common:actions.goToSettings')}
              </Btn>
            ) : undefined
          }
        />
      ))}
      <SecHead title={t('overview.link')} count={link.length} micro="SERVICE DEVICE LINK" />
      <div className={styles.board}>{link.map((r) => rowEl(r, p.highlight))}</div>
      <SecHead title={t('overview.run')} count={run.length} micro="RUNTIME 1H" />
      <div className={styles.board}>{run.map((r) => rowEl(r, p.highlight))}</div>
      <ErrorPanel now={p.now} go={p.go} />
      {p.source && <Source info={p.source} />}
    </div>
  );
}

/** The only yellow button of a view: agentd is gone. */
export function RestartAgentd({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation('common');
  return (
    <Btn size="sm" variant="primary" icon="refresh" onClick={onClick}>
      {t('actions.restartBackgroundService')}
    </Btn>
  );
}

function rowEl({ key, ...r }: Row, highlight: string | null) {
  return <DeviceRow key={key} {...r} highlight={highlight === key} data-nav-target={`proc-${key}`} data-row={key} />;
}

const tick = (value: string, unit: string | undefined, label: string, tone: 'main' | 'ink' | 'warn' | 'bad' = 'main', opt = false): ReactNode =>
  opt ? (
    <span className={styles.opt} key={label}>
      <ReadTick value={value} unit={unit} label={label} tone={tone} />
    </span>
  ) : (
    <ReadTick key={label} value={value} unit={unit} label={label} tone={tone} />
  );

/** The rows' content from the health, process and /diag/state reads. */
export function rowsOf(p: OverviewProps): { link: Row[]; run: Row[] } {
  const gone = p.staleAt != null;
  const at = p.staleAt ? formatClock(p.staleAt) : null;
  const proc = (k: string) => p.procs?.find((x) => x.key === k) ?? null;
  const agentd = proc('agentd');
  const avatar = proc('avatar');
  const services = SERVICE_ROWS.flatMap((k) => proc(k) ?? []);
  const h = p.health;
  const caps = (ids: (id: string) => boolean) => p.issues.filter((i) => ids(i.id));
  const t = i18next.t;
  const unknown = t('common:status.unknown');

  const [cpuV, cpuU] = gone ? ['—', undefined] : cpuParts(agentd?.cpu_percent ?? null);
  const [memV, memU] = gone ? ['—', undefined] : memParts(agentd?.memory_mb ?? null);
  const agentdRow: Row = {
    key: 'agentd',
    icon: 'data',
    name: t('diag:shared.agentd'),
    sub: agentd?.pid != null ? `agentd │ pid ${agentd.pid}` : 'agentd',
    state: gone ? 'failed' : agentd ? lampOf(agentd) : 'idle',
    stateLabel: gone ? t('common:status.notResponding') : (agentd?.status_text ?? unknown),
    why: gone
      ? at
        ? t('diag:overview.agentd.goneSince', { time: at })
        : t('diag:overview.agentd.unreadable')
      : !p.d
        ? t('diag:overview.agentd.unreadable')
        : p.unreadAt != null
          ? t('diag:overview.agentd.unreadableSince', { time: formatClock(p.unreadAt) })
          : h?.agentd.up && h.agentd.started_at
            ? t('diag:overview.agentd.upFor', { time: formatDuration(p.now - h.agentd.started_at) })
            : t('diag:overview.agentd.linkOk'),
    reads: [
      tick(cpuV, cpuU, 'CPU', levelOf(gone || agentd?.cpu_percent == null ? null : agentd.cpu_percent * (agentd.cores ?? 1), LIMITS.agentd.cpu) ?? 'main'),
      tick(memV, memU, t('diag:shared.memory'), levelOf(gone ? null : (agentd?.memory_mb ?? null), LIMITS.agentd.mem) ?? 'ink', true),
    ],
    go: { label: t('diag:shared.viewProc'), onClick: () => p.onTab('proc') },
  };

  const kernelIssue = caps((id) => KERNEL_CAPS.has(id))[0];
  const rt = p.runtime;
  const runtimeRow: Row = {
    key: 'runtime',
    icon: 'kernel',
    name: t('diag:overview.runtime.name'),
    sub: [h?.runtime.name || null, rt?.model || null].filter(Boolean).join(' │ ') || '—',
    child: 'mid',
    ...(gone
      ? { state: 'idle' as const, stateLabel: unknown, why: t('diag:overview.runtime.gone'), dim: true }
      : h?.runtime.ready
        ? p.capsUnread
          ? { state: 'idle' as const, stateLabel: unknown, why: t('diag:overview.runtime.unreadable') }
          : kernelIssue
            ? { state: 'warning' as const, stateLabel: kernelIssue.title, why: kernelIssue.detail }
            : { state: 'ok' as const, stateLabel: t('common:status.ready'), why: t('diag:overview.runtime.ok') }
        : {
            state: 'failed' as const,
            stateLabel: t('common:status.unavailable'),
            why: kernelIssue?.detail ?? (h?.runtime.error ? (CAP_REASON[h.runtime.error] ?? t('diag:cap.other')) : t('diag:overview.runtime.unreadable')),
          }),
    micro: 'RUNTIME',
    go: { label: t('diag:overview.runtime.go'), external: true, onClick: () => p.go(kernelIssue?.to ?? { page: 'settings', group: 'kernel', item: 'kernel' }) },
  };

  const p95 = (v: number | null) => (v == null ? ['—', undefined] : [v.toFixed(1), 'ms']) as [string, string | undefined];
  const backoff = avatar?.backoff_s;
  const avatarRow: Row = {
    key: 'avatar',
    icon: 'user',
    name: t('diag:overview.avatar.name'),
    sub: avatar?.pid != null ? t('diag:overview.avatar.subPid', { pid: avatar.pid }) : t('diag:shared.renderHost'),
    child: 'mid',
    state: avatar ? lampOf(avatar) : 'idle',
    stateLabel: avatar?.status_text ?? unknown,
    why:
      backoff != null
        ? t('diag:overview.restartIn', { count: backoff })
        : avatar && avatar.tone === 'running'
          ? p.fps != null
            ? p.over > 0
              ? t('diag:overview.avatar.overBudget', { count: p.over })
              : t('diag:overview.avatar.steady')
            : p.renderWhy
          : t('diag:overview.avatar.hidden'),
    actions:
      avatar && avatar.tone !== 'running' && backoff == null ? (
        <Btn size="sm" variant="secondary" icon="refresh" onClick={() => p.onRestart('avatar')}>
          {t('diag:shared.restartAvatar')}
        </Btn>
      ) : undefined,
    reads:
      p.fps != null
        ? [tick(String(Math.round(p.fps)), 'fps', t('diag:host.fps')), tick(...p95(p.p95), 'P95', p.over > 0 ? 'warn' : 'ink', true)]
        : undefined,
    micro: 'AVATAR',
    go: { label: t('diag:overview.avatar.go'), onClick: () => p.onTab('render') },
  };

  const tts = p.d?.connections.tts;
  const v = h?.voice.state ?? 'unknown';
  const voiceIssue = caps((id) => id === 'voice')[0];
  const retry = h?.voice.retryAfterS;
  const reason = h?.voice.reason;
  const said = voiceText(v, null, reason);
  const voiceRow: Row = {
    key: 'voice',
    icon: 'voice',
    name: t('plugins:voice'),
    sub: [tts ? (voiceSource(tts.provider) ?? 'TTS') : 'TTS', p.d?.mouth_voice.muted ? t('diag:shared.muted') : null].filter(Boolean).join(' │ '),
    child: services.length > 0 ? 'mid' : 'last',
    micro: 'TTS',
    go: { label: t('diag:overview.voice.go'), external: true, onClick: () => p.go({ page: 'settings', group: 'perm', item: 'tts' }) },
    ...(gone
      ? { state: 'idle' as const, stateLabel: unknown, why: t('diag:overview.voice.gone'), dim: true }
      : v === 'unreachable'
        ? {
            state: 'failed' as const,
            stateLabel: t('common:status.cantConnect'),
            why: [
              tts?.result && tts.result !== 'complete' && tts.result !== 'cancelled' ? ttsText(tts.result) : voiceIssue?.detail,
              retry ? t('diag:overview.voice.retryIn', { count: Math.ceil(retry) }) : t('diag:overview.voice.textOnly'),
            ]
              .filter(Boolean)
              .join(' │ '),
            actions: (
              <Btn size="sm" variant="secondary" icon="refresh" onClick={p.onVoiceReset}>
                {t('diag:overview.voice.reconnect')}
              </Btn>
            ),
          }
        : {
            state: (v === 'ready' ? 'ok' : v === 'probing' ? 'waiting' : 'idle') as VisualStateKey,
            stateLabel: v === 'ready' ? t('common:status.ready') : reason ? voiceShort(v, reason) : voiceText(v, null),
            why:
              v === 'off'
                ? reason && reason !== 'not_configured' ? said : CAP_REASON.no_tts
                : said !== voiceText(v, null)
                  ? said
                  : tts?.at ? t('diag:overview.voice.lastLine', { time: formatClock(Date.parse(tts.at)) }) : said,
          }),
  };

  const serviceRows: Row[] = services.map((s, i) => ({
    key: s.key,
    icon: 'sync',
    name: s.name,
    sub: s.pid != null ? `${s.sub} │ pid ${s.pid}` : s.sub,
    child: i === services.length - 1 ? 'last' : 'mid',
    state: lampOf(s),
    stateLabel: s.status_text,
    why: s.backoff_s != null ? t('diag:overview.restartIn', { count: s.backoff_s }) : t('diag:overview.service.why'),
    actions:
      lampOf(s) === 'ok' ? undefined : (
        <Btn size="sm" go onClick={() => p.go(serviceTarget(s.key as ServiceId))}>
          {t('common:actions.goToSettings')}
        </Btn>
      ),
    micro: s.key.toUpperCase(),
    go: { label: t('diag:shared.viewProc'), onClick: () => p.onTab('proc') },
  }));

  const f = p.flow;
  const flowRow: Row = {
    key: 'flow',
    icon: 'hub',
    name: t('diag:flow.title'),
    sub: t('diag:shared.lastHour'),
    go: { label: t('diag:overview.flow.go'), onClick: () => p.onTab('flow') },
    reads: [
      tick(f.unread != null ? '—' : String(f.turns), undefined, t('diag:overview.flow.turns')),
      tick(f.unread != null ? '—' : String(f.fails), undefined, t('common:status.failed'), f.fails ? 'bad' : 'ink', true),
    ],
    ...(gone
      ? { state: 'idle' as const, stateLabel: at ? t('diag:overview.flow.stoppedAt', { time: at }) : unknown, why: t('diag:overview.flow.gone'), dim: true }
      : f.unread != null
        ? { state: 'idle' as const, stateLabel: unknown, why: t('diag:flow.turnsUnreadable', { why: f.unread }), dim: true }
        : f.fails > 0
          ? {
              state: 'warning' as const,
              stateLabel: t('diag:overview.flow.hasFails'),
              why: [f.worst ? t('diag:overview.flow.worst', { node: f.worst.label, count: f.worst.n }) : null, f.approvals ? t('diag:shared.approvals', { count: f.approvals }) : null]
                .filter(Boolean)
                .join(' │ '),
            }
          : f.approvals
            ? { state: 'waiting' as const, stateLabel: STATE_TEXT.att, why: t('diag:shared.approvals', { count: f.approvals }) }
            : f.turns === 0
              ? { state: 'idle' as const, stateLabel: t('common:status.idle'), why: t('diag:shared.noTurnsLastHour') }
              : { state: 'ok' as const, stateLabel: STATE_TEXT.ok, why: t('diag:overview.flow.noFails') }),
  };

  const g = p.d?.gate;
  const holds = g ? gateHolds(g) : [];
  const gateRow: Row = {
    key: 'gate',
    icon: 'radio',
    name: t('diag:gate.name'),
    sub: t('diag:shared.today'),
    go: { label: t('diag:overview.gate.go'), onClick: () => p.onTab('state') },
    ...(gone || !g
      ? { state: 'idle' as const, stateLabel: unknown, why: gone ? t('diag:shared.agentdDisconnected') : t('diag:overview.gate.unreadable'), dim: gone, micro: 'GATE' }
      : {
          state: (holds.length ? 'warning' : 'ok') as VisualStateKey,
          stateLabel: holds.length ? t('diag:overview.gate.held') : t('diag:overview.gate.allowed'),
          why: holds.length ? holds.join(' │ ') : t('diag:overview.gate.clear'),
          reads: [tick(String(g.today), undefined, t('diag:shared.today')), tick(String(g.blocked_today), undefined, t('diag:gate.blocked'), 'ink', true)],
          actions: g.enabled ? undefined : (
            <Btn size="sm" go onClick={() => p.go(SPEAK_WHEN)}>
              {t('common:actions.goToSettings')}
            </Btn>
          ),
        }),
  };

  return { link: [agentdRow, runtimeRow, avatarRow, voiceRow, ...serviceRows], run: [flowRow, gateRow] };
}

/** 运行来源: the packaged app, or a dev deployment marked in the warning colour so a test does not run the wrong build. */
function Source({ info }: { info: AppInfo }) {
  const { t } = useTranslation('diag');
  const dev = info.source === 'dev';
  return (
    <p className={styles.source} data-dev={dev || undefined}>
      <Barcode width={28} height={12} />
      {dev && (
        <span className={styles.warnMark} aria-hidden="true">
          ▲
        </span>
      )}
      <span>{t('overview.source.label')}</span>
      {dev ? (
        <>
          <b>{t('overview.source.dev')}</b>
          <span className="num" data-selectable title={info.devCommit}>
            {info.devCommit.slice(0, 9) || t('overview.source.noReceipt')}
          </span>
          {info.devDirty && <span>{t('overview.source.dirty')}</span>}
        </>
      ) : (
        <>
          <b>{t('overview.source.packaged')}</b>
          {info.buildGit && (
            <span className="num" data-selectable>
              {info.buildGit.slice(0, 9)}
            </span>
          )}
        </>
      )}
    </p>
  );
}
