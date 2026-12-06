import type { ReactNode } from 'react';
import { PLUGINS } from '../../../../../protocol/plugins/plugins.generated.mts';
import { getBridge } from '../../../bridge';
import { importVoiceBase, retryVoiceBase } from '../../../bridge/agentd';
import type { RuntimeService } from '../../../bridge/runtimeSnapshot';
import type { VisualStateKey } from '../../../domain/states';
import { usePlugins, type PluginId } from '../../../shell/plugins';
import type { ServiceId, ServiceMode, ServiceRecord } from '../../../bridge/services';
import { voiceInterface, voiceLamp, VOICE_INTERFACES, type VoiceInterface } from '../../../domain/voiceState';
import { Btn, Field, IconBtn, RadioDot, RadioDotGroup } from '../../../ui';
import { GameSeg, StatusLamp } from '../../../ui/game';
import { failure } from '../api';
import { useSettings } from '../ctx';
import { draftOf, problem, recordOf, SERVICE_NAME, serviceRow, type ServiceDraft } from '../servicesDraft';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { ComponentLine, Progress, VOICE_ENGINE, type Components } from './Components';
import { LlmSecretRows, MocapTokenRow, MotionTokenRow } from './ServiceSecrets';
import { TtsSecretRows } from './SpeakService';
import rows from '../rows.module.css';
import styles from './Services.module.css';

export interface ServicesGroupProps {
  /** The saved records, as config.json holds them. */
  records: Record<ServiceId, ServiceRecord>;
  runtimes: Record<ServiceId, RuntimeService | null>;
  onStart: (id: ServiceId) => void;
  onStop: (id: ServiceId) => void;
  onRestart: (id: ServiceId) => void;
  onLogs: (id: ServiceId) => void;
  disabled: boolean;
  /** 组件's read, for the built-in voice engine's row. */
  components?: Components;
}

/** Each card and what uses it; the voice card holds the three voice interfaces' services. */
const SERVICES: Array<[ServiceId, string]> = [
  ['tts', '所有角色共用，切换角色时换成该角色的声线'],
  ['motion', '用于生成角色动作'],
  ['mocap', '用于视频动作捕捉'],
  ['llm', 'Pi 选择「兼容 API」时使用'],
];

const MODES: Array<{ value: ServiceMode; label: string }> = [
  { value: 'off', label: '关闭' },
  { value: 'url', label: '地址' },
  { value: 'ssh', label: 'SSH' },
  { value: 'local', label: '本机命令' },
];
/** A voice interface's service has no 关闭: picking another interface stops using it. */
const SERVICE_MODES = MODES.filter((m) => m.value !== 'off');
/** The GPT-SoVITS 接口 also runs on the built-in engine. */
const BUILTIN = 'builtin';
const GSV_MODES = [{ value: BUILTIN, label: '应用内置' }, ...SERVICE_MODES];
const GSV_VARIANTS = [{ value: 'v5turbo', label: '快速 turbo' }, { value: 'v5dev', label: '细腻 dev' }];
const MODE_LABEL = Object.fromEntries(MODES.map((m) => [m.value, m.label])) as Record<ServiceMode, string>;

const STATE: Record<string, [VisualStateKey, string]> = {
  stopped: ['stopped', '未启动'],
  starting: ['waiting', '启动中'],
  running: ['ok', '运行中'],
  backoff: ['waiting', '重连中'],
  port_in_use: ['broken', '端口被占用'],
  failed: ['broken', '启动失败'],
  external: ['ok', '沿用已有转发'],
};
const LIVE: ReadonlySet<string> = new Set(['running', 'starting', 'backoff']);

const OFF_REASON = '当前不可操作';
/** The plug-in a service serves; with it off the shell neither runs nor checks the service. */
const OWNER = new Map<string, PluginId>(PLUGINS.flatMap((p) => p.required_services.map((s) => [s, p.id] as const)));

/** What each voice interface is. */
const INTERFACE_DESC: Record<VoiceInterface, string> = {
  gsv: '原版 GPT-SoVITS 的 /tts 接口，gsv.cpp、MLX 与各加速版也用它',
  openai: '/v1/audio/speech，用服务自带的音色',
  sync: '本应用的语音服务，同时给出口型时间，需要 NVIDIA 显卡',
};
/** The service each voice interface connects to. */
const INTERFACE_SERVICE: Record<VoiceInterface, ServiceId> = { gsv: 'tts_api', openai: 'tts_openai', sync: 'tts' };

/** 服务: one card per service; a change is a draft of the page, applied whole with the bottom bar. */
export function ServicesGroup({ records, runtimes, disabled, components, ...on }: ServicesGroupProps) {
  return (
    <SetSection
      title="服务"
      info="仅 SSH 与本机命令模式由应用托管启停。修改后须点击底部「应用」，生效后将自动重启对应服务与后台服务。更换服务地址将清除原有的访问令牌或 API Key。"
    >
      {SERVICES.map(([id, use]) =>
        id === 'tts' ? (
          <VoiceCard key={id} use={use} records={records} runtimes={runtimes} disabled={disabled} components={components} {...on} />
        ) : (
          <Service key={id} id={id} use={use} record={records[id]} runtime={runtimes[id]} disabled={disabled} {...on} />
        ),
      )}
    </SetSection>
  );
}

type RunProps = Pick<ServicesGroupProps, 'onStart' | 'onStop' | 'onRestart' | 'onLogs' | 'disabled'>;
type ServiceProps = RunProps & { id: ServiceId; use: string; record: ServiceRecord; runtime: RuntimeService | null };

/** One service's draft in the page model, and its fields. */
function useServiceDraft(id: ServiceId, record: ServiceRecord, disabled: boolean) {
  const { model } = useSettings();
  const row = serviceRow(id);
  const name = SERVICE_NAME[id];
  const held = model.draft[row];
  const dirty = typeof held === 'string';
  const draft: ServiceDraft = dirty ? (JSON.parse(held) as ServiceDraft) : draftOf(record);
  const why = problem(recordOf(draft));
  const refused = model.rejected[row];
  // Shown once the draft differs, so an untouched card is not red.
  const bad = (key: string) => (dirty && why?.[0] === key ? why[1] : refused?.field === key ? refused.message : undefined);
  const put = (patch: Partial<ServiceDraft>) => {
    const next = { ...draft, ...patch };
    model.setDraft(({ [row]: _old, ...rest }) => (JSON.stringify(next) === JSON.stringify(draftOf(record)) ? rest : { ...rest, [row]: JSON.stringify(next) }));
  };

  const field = (key: 'url' | 'ssh_host' | 'start_script' | 'cwd' | 'command', title: string, placeholder?: string, hint?: string) => (
    <SetRow
      id={`svc_${id}_${key}`}
      title={title}
      desc={bad(key) ?? hint}
      descTone={bad(key) ? 'bad' : undefined}
      control={
        <Field
          label={`${name} ${title}`}
          invalid={bad(key) != null}
          placeholder={placeholder}
          value={draft[key]}
          disabled={disabled}
          spellCheck={false}
          onChange={(v) => put({ [key]: v })}
        />
      }
    />
  );
  /** The fields of the 接法 picked: the address, then the ssh host and script or the command and its directory. */
  const fields = (
    <>
      {field('url', '地址', draft.mode === 'url' ? 'http://主机:端口' : 'http://127.0.0.1:端口', draft.mode === 'ssh' ? '本机隧道映射地址' : undefined)}
      {draft.mode === 'ssh' && (
        <>
          {field('ssh_host', 'SSH 主机')}
          {field('start_script', '启动脚本')}
        </>
      )}
      {draft.mode === 'local' && (
        <>
          {field('command', '命令')}
          {field('cwd', '工作目录')}
        </>
      )}
    </>
  );
  return { row, name, dirty, draft, put, fields };
}

/** The saved record's run state: the lamp, the supervisor's note and start/stop/restart/logs, shown on a card's head. */
function useRun(id: ServiceId, record: ServiceRecord, runtime: RuntimeService | null, { disabled, onStart, onStop, onRestart, onLogs }: RunProps, pluginOff = false) {
  const name = SERVICE_NAME[id];
  // The lamp and the run controls describe the saved record, which is what runs.
  const runs = record.mode === 'ssh' || record.mode === 'local';
  const managed = runs && !pluginOff;
  // A reply about another mode describes what ran before the last save.
  const rt = runtime?.mode === record.mode ? runtime : null;
  const kind = rt?.state?.kind;
  const live = kind != null && LIVE.has(kind);
  let lamp: ReactNode = null;
  if (managed) {
    const [tone, text]: [VisualStateKey, string] = kind ? (STATE[kind] ?? ['idle', kind]) : ['idle', '未读取'];
    lamp = <StatusLamp size="sm" state={tone} label={text} />;
  }
  const note = managed ? [rt?.state?.reason, rt?.detail].filter(Boolean).join(' │ ') : '';
  const controls = (
    <>
      {lamp}
      {managed && rt?.pid != null && <span className={styles.pid}>PID {rt.pid}</span>}
      {managed && kind !== 'external' &&
        (live ? (
          <IconBtn icon="stop" label={`停止${name}`} disabled={disabled} disabledReason={OFF_REASON} onClick={() => onStop(id)} />
        ) : (
          <IconBtn icon="play" label={`启动${name}`} disabled={disabled || !rt} disabledReason={disabled ? OFF_REASON : '尚未读取状态'} onClick={() => onStart(id)} />
        ))}
      {managed && live && kind !== 'starting' && <IconBtn icon="refresh" label={`重启${name}`} disabled={disabled} disabledReason={OFF_REASON} onClick={() => onRestart(id)} />}
      {runs && <IconBtn icon="file" label={`${name}日志`} disabled={disabled} disabledReason={OFF_REASON} onClick={() => onLogs(id)} />}
    </>
  );
  return { managed, rt, controls, note };
}

/** A card's frame: its name, who uses it, the draft mark and the head's controls, then its rows. */
function Card({ row, name, use, mark, ctl, note, children }: { row: string; name: string; use: string; mark: string | null; ctl: ReactNode; note: string; children?: ReactNode }) {
  const { hl } = useSettings();
  return (
    <section
      id={`set-${row}`}
      aria-label={name}
      className={[styles.card, hl === row && rows.hl].filter(Boolean).join(' ')}
      data-row={row}
      data-nav-target={`set-${row}`}
    >
      <header className={styles.head}>
        <div className={styles.title}>
          <h4 className={styles.name}>{name}</h4>
          <span className={styles.use}>{use}</span>
          {mark && (
            <span className={rows.mark} data-k="draft">
              {mark}
            </span>
          )}
        </div>
        <div className={styles.ctl}>{ctl}</div>
      </header>
      {note && <p className={styles.note}>{note}</p>}
      {children}
    </section>
  );
}

/** A card: name, who uses it, the lamp, start/stop and 接法 on its head; the fields of the 接法 picked, then its secret. */
function Service({ id, use, record, runtime, ...run }: ServiceProps) {
  const { row, name, dirty, draft, put, fields } = useServiceDraft(id, record, run.disabled);
  const plugins = usePlugins();
  const owner = OWNER.get(id);
  const pluginOff = owner !== undefined && !plugins[owner];
  const { managed, rt, controls, note } = useRun(id, record, runtime, run, pluginOff);
  let lamp: ReactNode = null;
  if (record.mode === 'off') lamp = <StatusLamp size="sm" state="stopped" label="未启用" />;
  else if (pluginOff) lamp = <StatusLamp size="sm" state="stopped" label="未启用：功能已关闭" />;
  else if (!managed) {
    const reachable = rt?.reachable ?? null;
    lamp = reachable === null ? <StatusLamp size="sm" state="waiting" label="检测中" />
      : <StatusLamp size="sm" state={reachable ? 'ok' : 'broken'} label={reachable ? '可连接' : '连不上'} />;
  }
  return (
    <Card
      row={row}
      name={name}
      use={use}
      mark={dirty ? `未应用 │ 当前：${MODE_LABEL[record.mode]}` : null}
      note={note}
      ctl={
        <>
          {lamp}
          {controls}
          <GameSeg variant="setting" label={`${name} 连接方式`} value={draft.mode} options={MODES} disabled={run.disabled} onChange={(v) => put({ mode: v as ServiceMode })} />
        </>
      }
    >
      {draft.mode !== 'off' && (
        <div className={styles.body}>
          {fields}
          {id === 'motion' && <MotionTokenRow pending={dirty} configured={record.mode !== 'off'} />}
          {id === 'mocap' && <MocapTokenRow pending={dirty} />}
          {id === 'llm' && <LlmSecretRows pending={dirty} />}
        </div>
      )}
    </Card>
  );
}

type VoiceCardProps = RunProps & Pick<ServicesGroupProps, 'records' | 'runtimes' | 'components'> & { use: string };

/**
 * 语音合成: the three voice interfaces as one choice, the lamp of diag's voice on the one picked; under it, how that interface
 * runs. GPT-SoVITS 接口 runs on the built-in engine (gsv_cpp) or a service of its own (gsv_api); the other two on their service.
 */
function VoiceCard({ use, records, runtimes, components, ...run }: VoiceCardProps) {
  const { model, ro, hl, diag, reload } = useSettings();
  const cards = {
    tts: useServiceDraft('tts', records.tts, run.disabled),
    tts_api: useServiceDraft('tts_api', records.tts_api, run.disabled),
    tts_openai: useServiceDraft('tts_openai', records.tts_openai, run.disabled),
  };
  const provider = model.value('voiceProvider');
  const picked = voiceInterface(provider);
  const builtin = provider === 'gsv_cpp';
  // The service the picked interface runs on; none for the built-in engine.
  const id = picked && !builtin ? INTERFACE_SERVICE[picked] : null;
  const card = id ? cards[id as keyof typeof cards] : null;
  const record = id ? records[id] : null;
  const runState = useRun(id ?? 'tts', record ?? records.tts, id ? runtimes[id] : null, run, !usePlugins().voice);

  // diag.voice is the engine that runs, which a switch saved but not restarted into is not.
  const waiting = 'voiceProvider' in model.pending;
  const [tone, text]: [VisualStateKey, string] = record?.mode === 'off' ? ['broken', '未填写地址'] : waiting ? ['waiting', '重启后台后生效']
    : !diag.voice ? ['idle', '未读取'] : voiceLamp(diag.voice, null);
  // gsv_api on a service not saved yet is part of that service's draft, so 撤销 or a refused 应用 keeps the engine that works.
  const setProvider = (v: string) => {
    const drafted = v === 'gsv_api' && records.tts_api.mode === 'off';
    model.setDraft(({ voiceProvider: _old, ...rest }) => (drafted && v !== model.vals.voiceProvider ? { ...rest, voiceProvider: v } : rest));
    if (!drafted) model.set('voiceProvider', v);
  };
  const pick = (i: VoiceInterface) => setProvider(i === 'gsv' ? (cards.tts_api.draft.mode === 'off' ? 'gsv_cpp' : 'gsv_api') : i === 'openai' ? 'openai_speech' : 'gsv_remote');

  // 运行方式: 应用内置 is the gsv_cpp provider; a service's 接法 is its record's mode, and on the GPT-SoVITS 接口 picks gsv_api.
  const modeValue = builtin ? BUILTIN : card && card.draft.mode !== 'off' ? card.draft.mode : '';
  const setMode = (v: string) => {
    if (v === BUILTIN) {
      setProvider('gsv_cpp');
      return;
    }
    if (picked === 'gsv' && !builtin) cards.tts_api.put({ mode: v as ServiceMode });
    else if (picked === 'gsv') {
      setProvider('gsv_api');
      cards.tts_api.put({ mode: v as ServiceMode });
    } else card?.put({ mode: v as ServiceMode });
  };
  const label = VOICE_INTERFACES.find((i) => i.value === picked)?.label ?? '';
  const engine = components?.rows.find((r) => r.id === VOICE_ENGINE);
  const baseFailed = builtin && diag.voice?.reason?.startsWith('base_failed') === true;
  const retryBase = () =>
    void retryVoiceBase().then(
      () => reload('diag'),
      (e) => model.notify({ message: `下载底模失败：${failure(e).text}`, severity: 'danger', persistent: true }),
    );
  const importBase = async () => {
    const folder = await getBridge().files.pickFolder({ purpose: 'voice_base' });
    if (!folder) return;
    await importVoiceBase(folder).then(
      () => reload('diag'),
      (e) => model.notify({ message: `导入底模失败：${failure(e).text}`, severity: 'danger', persistent: true }),
    );
  };
  const missing = diag.voice?.reason?.match(/^base_failed:import_missing:(\d+)$/)?.[1];
  const importBtn = (
    <Btn disabled={run.disabled} disabledReason={OFF_REASON} onClick={() => void importBase()}>
      从文件夹导入
    </Btn>
  );

  return (
    <Card
      row={serviceRow('tts')}
      name="语音合成"
      use={use}
      mark={card?.dirty && record ? `未应用 │ 当前：${MODE_LABEL[record.mode]}` : null}
      note={id ? runState.note : ''}
      ctl={id ? runState.controls : null}
    >
      <div className={styles.body}>
        <RadioDotGroup label="语音合成接口" id="set-voiceProvider" data-row="voiceProvider" data-nav-target="set-voiceProvider" className={[styles.providers, hl === 'voiceProvider' && rows.hl].filter(Boolean).join(' ')}>
          {VOICE_INTERFACES.map((i, n) => {
            const on = picked === i.value;
            return (
              <SetRow
                key={i.value}
                id={`voiceProvider.${i.value}`}
                title={i.label}
                desc={INTERFACE_DESC[i.value]}
                control={
                  <>
                    {on && <StatusLamp size="sm" state={tone} label={text} />}
                    <RadioDot label={i.label} checked={on} tabStop={picked ? on : n === 0} disabled={ro} onSelect={() => pick(i.value)} />
                  </>
                }
              />
            );
          })}
        </RadioDotGroup>
        {picked && (
          <SetRow
            id="voiceMode"
            title="运行方式"
            control={
              <GameSeg
                variant="setting"
                label={`${label} 运行方式`}
                value={modeValue}
                options={picked === 'gsv' ? GSV_MODES : SERVICE_MODES}
                disabled={run.disabled || ro}
                onChange={setMode}
              />
            }
          />
        )}
        {builtin && (
          <>
            {engine && components && <ComponentLine c={components} row={engine} info="第一次需要时会先问你，再下载约 2.6 GB 的底模。" />}
            <SetRow
              id="gsvVariant"
              title={labelOf('gsvVariant')}
              desc="快速出声快；细腻每句计算更多，出声更慢"
              info="细腻第一次使用前会先问你，再另外下载约 0.8 GB 的底模。显卡较弱时细腻可能跟不上播放，说话会断续。改动在重启后台后生效。"
              control={<GameSeg variant="setting" label={labelOf('gsvVariant')} value={String(model.value('gsvVariant'))} options={GSV_VARIANTS} disabled={ro} onChange={(v) => model.set('gsvVariant', v)} />}
            />
            {diag.voiceBaseAsk !== null && (
              <SetRow
                id="voiceBase"
                title="底模"
                desc={`未下载 │ ${diag.voiceBaseAsk}`}
                info="也可以先用别的方式下载这些文件放进一个文件夹再导入：Hugging Face 上 KakaruHayate/GSV.CPP 仓库里的文件，和 GitHub 上 r9y9/open_jtalk 发布的 open_jtalk_dic_utf_8-1.11.tar.gz。"
                control={
                  <>
                    {importBtn}
                    <Btn disabled={run.disabled} disabledReason={OFF_REASON} onClick={retryBase}>
                      下载
                    </Btn>
                  </>
                }
              />
            )}
            {diag.voiceBase !== null && (
              <SetRow id="voiceBase" title="底模" control={<Progress pct={Math.round(diag.voiceBase * 100)} label="底模下载进度" />} />
            )}
            {baseFailed && (
              <SetRow
                id="voiceBase"
                title="底模"
                desc={missing ? `文件夹里缺 ${missing} 个底模文件` : '底模下载失败'}
                descTone="bad"
                control={
                  <>
                    {importBtn}
                    <Btn disabled={run.disabled} disabledReason={OFF_REASON} onClick={retryBase}>
                      重试
                    </Btn>
                  </>
                }
              />
            )}
          </>
        )}
        {card && id && card.draft.mode !== 'off' && (
          <>
            {card.fields}
            <TtsSecretRows key={`${id} ${record?.url ?? ''}`} pending={card.dirty} waiting={waiting} service={id as 'tts' | 'tts_api' | 'tts_openai'} />
          </>
        )}
      </div>
    </Card>
  );
}
