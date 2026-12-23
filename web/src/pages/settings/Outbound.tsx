import { useTranslation } from 'react-i18next';
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { VOICE_PROVIDERS, voiceSource } from '../../domain/voiceState';
import i18next from '../../i18n';
import { usePlugins, type PluginState } from '../../shell/plugins';
import { chatRuns } from '../../shell/switches';
import { Btn } from '../../ui';
import { useSettings } from './ctx';
import { unreadText } from './diag';
import { KERNEL_LABEL, SVC } from './fields';
import { optionsOf } from './native';
import { labelOf, REGISTRY, rowShown } from './registry';
import { Slab } from './Slab';
import styles from './Outbound.module.css';

/** What a plug-in sends out (plugins.json `outbound`). */
type Kind = (typeof PLUGINS)[number]['outbound'][number];

/** One reading that can leave the machine: on (null: a switch it depends on was not read), and the row its switch lives on. */
interface Source {
  kind: Kind;
  label: string;
  row: string;
  /** What of the reading leaves, when a setting narrows it. */
  detail?: string;
  on: boolean | null;
}

/** A node of the 发送前 and 送到哪里 columns: its name, its value now, and the row that sets it. */
interface Stop {
  label: string;
  value: string | null;
  row: string;
  /** Greyed: nothing passes it now. */
  dim?: boolean;
}

/** privacy.py `saved_consent`: the window text `screen_context_level` (setting `grain`) lets out. */
const GRAIN_DETAIL: Record<string, string> = {
  get status() { return i18next.t('settingsItems:options.screen_context_level.status'); },
  get focused() { return i18next.t('settingsItems:options.screen_context_level.focused'); },
  get window() { return i18next.t('settingsItems:options.screen_context_level.window'); },
};

/** The outbound kinds that name a service, with the row that sets it up; the other kinds are readings the role kernel interprets. */
const SERVICE: Partial<Record<Kind, { readonly label: string; row: string }>> = {
  kernel: { get label() { return i18next.t('settings:outbound.modelService'); }, row: 'kcur' },
  tts: { get label() { return i18next.t('settings:outbound.ttsService'); }, row: 'voiceProvider' },
  motion: { get label() { return i18next.t('settings:outbound.motionService'); }, row: 'svc_motion' },
  mocap: { get label() { return i18next.t('settings:outbound.mocapService'); }, row: 'svc_mocap' },
  collaboration: { get label() { return labelOf('liveModel'); }, row: 'liveModel' },
};

/** The speech engines that run on this computer, as agentd reports them and as `voice_provider` names them. */
const LOCAL_VOICE: ReadonlySet<string> = new Set(['local-gsv', 'local-breeze']);
const LOCAL_VOICE_PROVIDER: ReadonlySet<string> = new Set(['gsv_cpp', 'breeze_cpp']);

const destOf = (k: Kind): Kind => (SERVICE[k] ? k : 'kernel');

/** Whether the selected role kernel is a cloud model; null when the kernel was not read. Pi on a keyless local service is held to loopback by agentd. */
function kernelCloud(kernel: unknown, acct: unknown): boolean | null {
  if (typeof kernel !== 'string' || !(kernel in KERNEL_LABEL)) return null;
  if (kernel !== 'pi') return true;
  return typeof acct === 'string' ? acct !== 'local_no_auth' : null;
}

function allowed(...states: Array<boolean | null>): boolean | null {
  if (states.includes(false)) return false;
  return states.includes(null) ? null : true;
}

/** A kind is collected only while a plug-in listing it in plugins.json `outbound` runs. */
const sending = (k: Kind, plugins: PluginState) => PLUGINS.some((p) => plugins[p.id] && (p.outbound as readonly Kind[]).includes(k));

/** Each reading and whether it is collected and sent under the switches now; the motion services' only while their feature runs. */
function useSources(): Source[] {
  const { model, perms, diag } = useSettings();
  const plugins = usePlugins();
  const on = (id: string) => {
    const value = model.value(id);
    return typeof value === 'boolean' ? value : null;
  };
  const recording = perms.find((p) => p.kind === 'screenRecording')?.state;
  // Windows has no such permission: `unsupported` holds nothing back.
  const shot = recording == null || recording === 'loading' || recording === 'unread' ? null : recording === 'granted' || recording === 'unsupported';
  const access = perms.find((p) => p.kind === 'accessibility')?.state;
  const noAccess = access === 'denied' || access === 'notDetermined';
  const grain = model.value('grain');
  const windowText = typeof grain === 'string' ? grain !== 'status' : null;
  // A setting's data is collected only while the plug-in owning its row runs.
  const read = (k: Kind, id: string, permitted: boolean | null = true) => allowed(sending(k, plugins), rowShown(id, plugins, true), on(id), permitted);
  const label = (k: 'chat' | 'wintext' | 'web' | 'typing' | 'shot' | 'bgshot' | 'agentSessions' | 'tts' | 'motion' | 'mocap') => i18next.t(`settings:outbound.${k}`);
  const used = diag.screenshots;
  return [
    // AI 对话's switch runs light_ai, or harness_bridge under an outside kernel: your words always go to the role kernel then.
    { kind: 'kernel', label: label('chat'), row: 'plugins.light_ai', on: chatRuns(plugins) },
    // No finer switch holds her memories back from outside programs.
    { kind: 'memory', label: i18next.t('settings:outbound.memory'), row: 'plugins.external_access', on: sending('memory', plugins) },
    // No finer switch holds the activity summary back.
    { kind: 'activity', label: i18next.t('settings:feature.outbound.activity'), row: 'plugins.screen_awareness', on: sending('activity', plugins) },
    { kind: 'actions', label: i18next.t('settings:feature.outbound.actions'), row: 'actions', on: read('actions', 'actions') },
    // At `status` saved_consent turns window text off whatever its own switch says; computer use and 屏幕识读 send the window text they read whatever both say, so the level limits nothing then.
    // Without Accessibility no window text is read at any level.
    { kind: 'wintext', label: label('wintext'), row: 'wintext', ...(noAccess ? { detail: i18next.t('settings:outbound.noAccessibility') } : typeof grain === 'string' && !plugins.computer_use && !plugins.screen_reading && { detail: GRAIN_DETAIL[grain] }), on: plugins.computer_use || plugins.screen_reading || read('wintext', 'wintext', windowText) },
    { kind: 'web', label: label('web'), row: 'web', on: read('web', 'web') },
    { kind: 'typing', label: label('typing'), row: 'typing', on: read('typing', 'typing') },
    { kind: 'shot', label: label('shot'), row: 'shot', ...(used && { detail: i18next.t('settings:outbound.shotsToday', { used: used.used, limit: used.limit }) }), on: read('shot', 'shot', shot) },
    { kind: 'bgshot', label: label('bgshot'), row: 'bgshot', on: read('bgshot', 'bgshot', shot) },
    { kind: 'agent_sessions', label: label('agentSessions'), row: 'plugins.coding_sessions', on: read('agent_sessions', 'agent_sessions') },
    { kind: 'tts', label: label('tts'), row: 'plugins.voice', on: sending('tts', plugins) },
    { kind: 'collaboration', label: i18next.t('settings:feature.outbound.collaboration'), row: 'plugins.screen_live', on: sending('collaboration', plugins) },
    ...(['motion', 'mocap'] as const).filter((k) => sending(k, plugins)).map((k) => ({ kind: k, label: label(k), row: k === 'motion' ? 'plugins.motion_generation' : 'plugins.motion_capture', on: true })),
  ];
}

/** 外部数据流向: what she reads, then redaction and the lists, then the services it goes to; one lane per service, each node opens its row.
 *  Under 1040 px the three columns stack, and each reading names where it goes. */
export function OutboundPlate() {
  const { diag, model, native, blacklist, goPage, goRow } = useSettings();
  const { t } = useTranslation(['settings', 'common']);
  const plugins = usePlugins();
  const sources = useSources();
  const lanes = [...new Set(sources.map((s) => destOf(s.kind)))];

  // The kernel rows wait for 应用: until then the backend sends out under the saved ones.
  const kernel = String(model.vals.kernel ?? '');
  const svc = String(model.vals.svc ?? '');
  const cloud = kernelCloud(model.vals.kernel, model.vals.acct);
  const kernelName = kernel === 'pi' ? `Pi │ ${SVC.find((o) => o.value === svc)?.label ?? t('outbound.modelService')}` : (KERNEL_LABEL[kernel] ?? t('rows.kernel'));
  const voiceLocal = diag.voiceSource ? LOCAL_VOICE.has(diag.voiceSource.provider) : LOCAL_VOICE_PROVIDER.has(String(model.value('voiceProvider')));
  const live = model.value('liveModel');
  const voiceName = (diag.voiceSource && voiceSource(diag.voiceSource.provider)) ?? VOICE_PROVIDERS.find((p) => p.value === model.value('voiceProvider'))?.label ?? null;
  // The motion services' lanes show only while their features run.
  const value: Record<string, string | null> = {
    kernel: cloud === false ? `${kernelName} │ ${t('outbound.local')}` : kernelName,
    tts: voiceLocal ? t('outbound.local') : voiceName,
    motion: t('common:status.on'),
    mocap: t('common:status.on'),
    collaboration: optionsOf(native?.rows.liveModel).find((o) => o.value === live)?.label ?? null,
  };

  const mask = model.value('mask');
  const listShown = rowShown('exclude', plugins, true);
  const lists: Stop = !listShown
    ? { label: labelOf('exclude'), value: t('outbound.listsOff', { feature: labelOf('plugins.screen_awareness') }), row: 'plugins.screen_awareness', dim: true }
    : {
        label: labelOf('exclude'),
        value: !blacklist ? null : blacklist.mode === 'allow'
          ? t('outbound.allowList', { n: Object.values(blacklist.allow).flat().length })
          : t('outbound.deny', { n: (['app_names', 'bundle_ids', 'domains', 'title_patterns'] as const).reduce((n, f) => n + (blacklist[f]?.length ?? 0), 0) }),
        row: 'exclude',
      };
  const filters: Stop[] = [
    { label: labelOf('mask'), value: mask === true ? t('common:status.on') : mask === false ? t('outbound.off') : null, row: 'mask', dim: mask !== true },
    lists,
  ];

  return (
    <Slab id="out" variant="plate" label={t('outbound.label')} title={REGISTRY.find((r) => r.id === 'out')?.label}>
      <div className={styles.flow}>
        <span className={styles.head} data-col="1">{t('outbound.colRead')}</span>
        <span className={styles.head} data-col="3">{t('outbound.colFilter')}</span>
        <span className={styles.head} data-col="5">{t('outbound.colDest')}</span>
        {lanes.map((lane) => {
          const from = sources.filter((s) => destOf(s.kind) === lane);
          const live = from.some((s) => s.on === true);
          const dest = SERVICE[lane]!;
          return [
            <div key={`${lane}-src`} className={styles.cell} data-col="1" data-live={live}>
              {from.map((s) => (
                <SourceNode key={s.kind} s={s} dest={dest.label} onGo={() => goRow(s.row)} />
              ))}
            </div>,
            <span key={`${lane}-g1`} className={styles.gut} data-col="2" data-live={live} aria-hidden="true" />,
            <div key={`${lane}-mid`} className={styles.cell} data-col="3" data-live={live} data-empty={lane !== 'kernel' || undefined}>
              {lane === 'kernel' && filters.map((f) => <StopNode key={f.row} stop={f} onGo={() => goRow(f.row)} />)}
            </div>,
            <span key={`${lane}-g2`} className={styles.gut} data-col="4" data-live={live} aria-hidden="true" />,
            <div key={`${lane}-dst`} className={styles.cell} data-col="5">
              <StopNode stop={{ label: dest.label, value: value[lane] ?? null, row: dest.row, dim: !live }} onGo={() => goRow(dest.row)} />
            </div>,
          ];
        })}
      </div>
      {diag.screenshots ? (
        <div className={styles.foot}>
          <Btn variant="link" onClick={() => goPage({ page: 'overview', tab: 'tm' })}>{t('outbound.shots')}</Btn>
        </div>
      ) : (
        diag.unread != null && <div className={styles.foot}>{unreadText(diag, 'screenshots')}</div>
      )}
    </Slab>
  );
}

function SourceNode({ s, dest, onGo }: { s: Source; dest: string; onGo: () => void }) {
  const { t } = useTranslation('settings');
  const name = s.detail ? t('outbound.withDetail', { label: s.label, detail: s.detail }) : s.label;
  const aria = s.on === true ? t('outbound.goOn', { label: name, dest }) : s.on === false ? t('outbound.goOff', { label: name }) : t('outbound.goUnread', { label: name });
  return (
    <button type="button" className={styles.node} data-on={s.on === true} aria-label={aria} title={t('outbound.goRow')} onClick={onGo}>
      <span className={styles.name}>{s.label}</span>
      {s.detail && <span className={styles.detail}>{s.detail}</span>}
      {s.on === true ? <span className={styles.to}>{t('outbound.to', { dest })}</span> : <span className={styles.state}>{s.on === false ? t('outbound.notOn') : t('outbound.unread')}</span>}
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
