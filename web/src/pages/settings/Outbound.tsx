import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { runtimeKind } from '../../domain/runtimeError';
import { VOICE_PROVIDERS, voiceSource } from '../../domain/voiceState';
import type { WireRuntimePublic } from '../../domain/wire';
import i18next from '../../i18n';
import { usePlugins, type PluginState } from '../../shell/plugins';
import { liveKey, readAcpAgents } from './api';
import { useSettings } from './ctx';
import { KERNEL_LABEL, SVC } from './fields';
import { labelOf, REGISTRY, rowShown } from './registry';
import { providerRelay } from './groups/ApiKey';
import { Slab } from './Slab';
import styles from './Outbound.module.css';

type Kind = (typeof PLUGINS)[number]['outbound'][number];

/** One reading that can leave the machine: on (null: a switch it depends on was not read), and the row its switch lives on. */
interface Source {
  kind: Kind;
  lane: Lane;
  label: string;
  row: string;
  detail?: string;
  on: boolean | null;
  /** The same for the background engine, where it does not get all the chat engine gets. */
  background?: boolean | null;
}

type Engine = ReturnType<typeof engineOf>;

interface Stop {
  label: string;
  value: string | null;
  row: string;
  dim?: boolean;
}

type Lane = 'kernel' | 'background' | 'tts' | 'motion' | 'mocap' | 'collaboration' | 'handoff' | 'external';

/** Where each lane ends, with the row that sets it up. */
const SERVICE: Record<Lane, { readonly label: string; row: string }> = {
  kernel: { get label() { return i18next.t('settings:outbound.modelService'); }, row: 'kcur' },
  background: { get label() { return labelOf('background'); }, row: 'background' },
  tts: { get label() { return i18next.t('settings:outbound.ttsService'); }, row: 'voiceProvider' },
  motion: { get label() { return i18next.t('settings:outbound.motionService'); }, row: 'svc_motion' },
  mocap: { get label() { return i18next.t('settings:outbound.mocapService'); }, row: 'svc_mocap' },
  collaboration: { get label() { return labelOf('liveModel'); }, row: 'liveModel' },
  handoff: { label: 'Claude Code, Codex', row: 'plugins.personal_agent' },
  external: { get label() { return i18next.t('settings:outbound.external'); }, row: 'plugins.external_access' },
};

/** The speech engines that run on this computer, as agentd reports them and as `voice_provider` names them. */
const LOCAL_VOICE: ReadonlySet<string> = new Set(['local-gsv', 'local-breeze']);
const LOCAL_VOICE_PROVIDER: ReadonlySet<string> = new Set(['gsv_cpp', 'breeze_cpp']);

/** The engine in force for the chat or the background work: `of` is the ACP agent, or the service Pi asks, `svc` unless it has its own. */
function engineOf(w: WireRuntimePublic, where: keyof WireRuntimePublic['routes'], svc: string) {
  const { backend, error, local } = w.routes[where];
  // A check still running holds no work back.
  const ready = error === null || runtimeKind(error) === 'wait';
  const saved = (where === 'background' && w.background) || w;
  // One that stands in for the saved engine takes nothing over from it.
  const own = saved.backend === backend ? saved : null;
  return { backend, ready, local, of: backend === 'acp' ? own?.acp_agent : backend === 'pi' ? own?.provider || svc : null };
}

function allowed(...states: Array<boolean | null>): boolean | null {
  if (states.includes(false)) return false;
  return states.includes(null) ? null : true;
}

/** A kind goes to its service only while a plug-in listing it in plugins.json `outbound` runs. */
const sending = (k: Kind, plugins: PluginState) => PLUGINS.some((p) => plugins[p.id] && (p.outbound as readonly Kind[]).includes(k));

/** Each reading and whether it is collected and sent under the switches now; the motion services' only while their feature runs. */
function useSources(): Source[] {
  const { model, perms, diag, runtime } = useSettings();
  const plugins = usePlugins();
  const on = (id: string) => {
    const value = model.value(id);
    if (value === undefined) return null;
    return value === true;
  };
  const recording = perms.find((p) => p.kind === 'screenRecording')?.state;
  // Windows has no such permission: `unsupported` holds nothing back.
  const shot = recording == null || recording === 'loading' || recording === 'unread' ? null : recording === 'granted' || recording === 'unsupported';
  const access = perms.find((p) => p.kind === 'accessibility')?.state;
  const noAccess = access === 'denied' || access === 'notDetermined';
  // A setting's data is collected only while the plug-in owning its row runs.
  const read = (k: Kind, id: string, permitted: boolean | null = true) => allowed(sending(k, plugins), rowShown(id, plugins, true), on(id), permitted);
  const label = (k: 'chat' | 'wintext' | 'typing' | 'shot' | 'bgshot' | 'agentSessions' | 'tts' | 'motion' | 'mocap') => i18next.t(`settings:outbound.${k}`);
  const used = diag.screenshots;
  const readsWindow = plugins.computer_use || plugins.screen_reading;
  const wintext = read('wintext', 'wintext');
  const shots = read('shot', 'shot', shot);
  const chat = runtime?.wire.routes.chat.backend;
  // In the page's order; null: no row while its feature is off.
  const table: Record<Kind, Omit<Source, 'kind'> | null> = {
    kernel: { lane: 'kernel', label: label('chat'), row: 'plugins.light_ai', on: plugins.light_ai },
    activity: { lane: 'kernel', label: i18next.t('settings:feature.outbound.activity'), row: 'plugins.screen_awareness', on: sending('activity', plugins) },
    actions: { lane: 'kernel', label: i18next.t('settings:feature.outbound.actions'), row: 'wintext', on: read('actions', 'wintext') },
    // Computer use and 屏幕识读 read the window they work in whatever the switch says; without Accessibility none is read.
    wintext: { lane: 'kernel', label: label('wintext'), row: 'wintext', ...(noAccess && { detail: i18next.t('settings:outbound.noAccessibility') }), on: readsWindow || wintext, background: plugins.computer_use || wintext },
    typing: { lane: 'kernel', label: label('typing'), row: 'typing', on: read('typing', 'typing') },
    // The background engine describes what 屏幕识读 takes for a chat model without picture input, which Claude Code never is.
    shot: { lane: 'kernel', label: label('shot'), row: 'shot', ...(used && { detail: i18next.t('settings:outbound.shotsToday', { used: used.used, limit: used.limit }) }), on: shots, background: allowed(plugins.screen_reading, shots, chat !== 'claude') },
    bgshot: { lane: 'kernel', label: label('bgshot'), row: 'bgshot', on: read('bgshot', 'bgshot', shot) },
    agent_sessions: { lane: 'kernel', label: label('agentSessions'), row: 'plugins.coding_sessions', on: read('agent_sessions', 'agent_sessions') },
    tts: { lane: 'tts', label: label('tts'), row: 'plugins.voice', on: sending('tts', plugins) },
    collaboration: { lane: 'collaboration', label: i18next.t('settings:feature.outbound.collaboration'), row: 'plugins.screen_live', on: sending('collaboration', plugins) },
    motion: sending('motion', plugins) ? { lane: 'motion', label: label('motion'), row: 'plugins.motion_generation', on: true } : null,
    mocap: sending('mocap', plugins) ? { lane: 'mocap', label: label('mocap'), row: 'plugins.motion_capture', on: true } : null,
    handoff: sending('handoff', plugins) ? { lane: 'handoff', label: i18next.t('settings:feature.outbound.handoff'), row: 'plugins.personal_agent', on: true } : null,
    // A look of her own is background work, which she takes none of while she speaks only when asked.
    watch: sending('watch', plugins) ? { lane: 'kernel', label: i18next.t('settings:feature.outbound.watch'), row: 'plugins.watch_together', on: shot, background: allowed(shot, on('speakUp')) } : null,
    // An outside program reads her shared memories and /integration/timeline.
    memory: sending('memory', plugins) ? { lane: 'external', label: i18next.t('settings:feature.outbound.memory'), row: 'plugins.external_access', on: true } : null,
    timeline: sending('timeline', plugins) ? { lane: 'external', label: i18next.t('settings:outbound.timeline'), row: 'wintext', on: allowed(plugins.screen_awareness, on('wintext')) } : null,
  };
  return (Object.keys(table) as Kind[]).flatMap((kind) => (table[kind] ? [{ kind, ...table[kind] }] : []));
}

/** 外部数据流向: what she reads, redaction and the lists, then one lane per service, the background engine's own while it is another one; each node opens its row. */
export function OutboundPlate() {
  const { diag, model, models, blacklist, runtime, goRow } = useSettings();
  const { t } = useTranslation(['settings', 'common', 'settingsGroups']);
  const key = useQuery({ queryKey: ['settings', 'live-key'], queryFn: liveKey, enabled: usePlugins().screen_live, retry: false }).data;
  const sources = useSources();

  const svc = String(model.vals.svc ?? '');
  const chat = runtime && engineOf(runtime.wire, 'chat', svc);
  const work = runtime && engineOf(runtime.wire, 'background', svc);
  const split = chat !== null && work !== null && (chat.backend !== work.backend || chat.of !== work.of);
  const agents = useQuery({ queryKey: ['settings', 'acp-agents'], queryFn: () => readAcpAgents(), enabled: split && (chat.backend === 'acp' || work.backend === 'acp'), retry: false }).data;
  const nameOf = ({ backend, of }: Engine) =>
    backend === 'pi' ? `Pi │ ${SVC.find((o) => o.value === of)?.label ?? t('outbound.modelService')}` : (agents?.find((a) => backend === 'acp' && a.id === of)?.name ?? KERNEL_LABEL[backend]!);
  /** `ready`: whether anything reaches it. */
  const engineValue = (e: Engine, ready: boolean) =>
    [nameOf(e), e.local && t('outbound.local'), !ready && t('settingsGroups:kernel.status.notReady')].filter(Boolean).join(' │ ');
  const kernelName = chat ? nameOf(chat) : t('rows.kernel');
  // With one engine for both, Codex and Claude Code take the background work without a readiness check.
  const chatReady = !split || chat.ready;

  const laneTo = (lane: Lane, from: Source[], ready = true) => ({ lane, from, ready, live: ready && from.some((s) => s.on === true) });
  const lanes = [...new Set(sources.map((s) => s.lane))].map((lane) => laneTo(lane, sources.filter((s) => s.lane === lane), lane !== 'kernel' || chatReady));
  const toWork = split ? sources.filter((s) => s.lane === 'kernel').map((s) => ({ ...s, on: s.background === undefined ? s.on : s.background })).filter((s) => s.on !== false) : [];
  const second = toWork.length ? laneTo('background', toWork, work!.ready) : null;
  if (second) lanes.splice(lanes.findIndex((l) => l.lane === 'kernel') + 1, 0, second);
  const voiceLocal = diag.voiceSource ? LOCAL_VOICE.has(diag.voiceSource.provider) : LOCAL_VOICE_PROVIDER.has(String(model.value('voiceProvider')));
  const voiceName = (diag.voiceSource && voiceSource(diag.voiceSource.provider)) ?? VOICE_PROVIDERS.find((p) => p.value === model.value('voiceProvider'))?.label ?? null;
  // The lanes of the motion services, outside programs and sessions show only while their features run.
  const value: Record<Lane, string | null> = {
    kernel: chat ? engineValue(chat, chatReady) : kernelName,
    background: work && engineValue(work, work.ready),
    tts: voiceLocal ? t('outbound.local') : voiceName,
    motion: t('common:status.on'),
    mocap: t('common:status.on'),
    external: t('common:status.on'),
    handoff: t('common:status.on'),
    collaboration: key?.payer === 'chat' ? kernelName : key?.payer === 'claude_key' ? models && (providerRelay(models, 'anthropic') ?? 'Anthropic') : key?.payer === 'claude' ? 'Anthropic' : key?.payer ? 'OpenAI' : null,
  };

  const mask = model.value('mask');
  const filters: Stop[] = [
    { label: labelOf('mask'), value: mask === true ? t('common:status.on') : mask === false ? t('outbound.off') : null, row: 'mask', dim: mask !== true },
    { label: labelOf('exclude'), value: blacklist && t('outbound.deny', { n: Object.values(blacklist).flat().length }), row: 'exclude' },
  ];

  return (
    <Slab id="out" variant="plate" label={t('outbound.label')} title={REGISTRY.find((r) => r.id === 'out')?.label}>
      <div className={styles.flow}>
        <span className={styles.head} data-col="1">{t('outbound.colRead')}</span>
        <span className={styles.head} data-col="3">{t('outbound.colFilter')}</span>
        <span className={styles.head} data-col="5">{t('outbound.colDest')}</span>
        {lanes.map(({ lane, from, ready, live }) => {
          const dest = SERVICE[lane];
          return [
            <div key={`${lane}-src`} className={styles.cell} data-col="1" data-live={live}>
              {from.map((s) => (
                <SourceNode key={s.kind} s={s} ready={ready} dest={dest.label} onGo={() => goRow(s.row)} />
              ))}
            </div>,
            <span key={`${lane}-g1`} className={styles.gut} data-col="2" data-live={live} aria-hidden="true" />,
            // The two engines' lanes run through one filter cell.
            lane === 'kernel' ? (
              <div key={`${lane}-mid`} className={styles.cell} data-col="3" data-live={live || second?.live === true} data-shared={second !== null || undefined}>
                {filters.map((f) => <StopNode key={f.row} stop={f} onGo={() => goRow(f.row)} />)}
              </div>
            ) : (
              lane !== 'background' && <div key={`${lane}-mid`} className={styles.cell} data-col="3" data-live={live} data-empty />
            ),
            <span key={`${lane}-g2`} className={styles.gut} data-col="4" data-live={live} aria-hidden="true" />,
            <div key={`${lane}-dst`} className={styles.cell} data-col="5">
              <StopNode stop={{ label: dest.label, value: value[lane], row: dest.row, dim: !live }} onGo={() => goRow(dest.row)} />
            </div>,
          ];
        })}
      </div>
    </Slab>
  );
}

function SourceNode({ s, ready, dest, onGo }: { s: Source; ready: boolean; dest: string; onGo: () => void }) {
  const { t } = useTranslation('settings');
  const name = s.detail ? t('outbound.withDetail', { label: s.label, detail: s.detail }) : s.label;
  const goes = s.on === true && ready;
  const aria = goes ? t('outbound.goOn', { label: name, dest }) : s.on === true ? t('outbound.goHeld', { label: name }) : s.on === false ? t('outbound.goOff', { label: name }) : t('outbound.goUnread', { label: name });
  return (
    <button type="button" className={styles.node} data-on={goes} aria-label={aria} title={t('outbound.goRow')} onClick={onGo}>
      <span className={styles.name}>{s.label}</span>
      {s.detail && <span className={styles.detail}>{s.detail}</span>}
      {goes ? <span className={styles.to}>{t('outbound.to', { dest })}</span> : <span className={styles.state}>{t(s.on === true ? 'outbound.held' : s.on === false ? 'outbound.notOn' : 'outbound.unread')}</span>}
    </button>
  );
}

function StopNode({ stop, onGo }: { stop: Stop; onGo: () => void }) {
  const { t } = useTranslation('settings');
  return (
    <button type="button" className={styles.node} data-on={!stop.dim} aria-label={t('outbound.goNode', { label: stop.label, state: stop.value ?? t('outbound.unread') })} title={t('outbound.goRow')} onClick={onGo}>
      <span className={styles.name}>{stop.label}</span>
      <span className={styles.detail}>{stop.value ?? t('outbound.unread')}</span>
    </button>
  );
}
