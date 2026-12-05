import type { ReactNode } from 'react';
import type { RuntimeService } from '../../../bridge/runtimeSnapshot';
import type { VisualStateKey } from '../../../domain/states';
import type { ServiceId, ServiceMode, ServiceRecord } from '../../../bridge/services';
import { voiceLamp, VOICE_PROVIDERS } from '../../../domain/voiceState';
import { Field, IconBtn, RadioDot, RadioDotGroup } from '../../../ui';
import { GameSeg, StatusLamp } from '../../../ui/game';
import { useSettings } from '../ctx';
import { draftOf, problem, recordOf, SERVICE_NAME, serviceRow, type ServiceDraft } from '../servicesDraft';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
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
}

/** Each service and what uses it. */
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
/** The voice card has no 关闭: picking GPT-SoVITS 引擎 stops using it. */
const TTS_MODES = MODES.filter((m) => m.value !== 'off');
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

/** What each voice provider does; the engine's ⓘ says what its first use downloads. */
const PROVIDER_USE: Record<string, [desc: string, info?: string]> = {
  gsv_cpp: ['在这台电脑上用角色包里的声音模型合成', '首次使用前会下载约 2.4 GB 的底模。'],
  gsv_remote: ['连接你部署的 GPT-SoVITS'],
};

/** 服务: one card per service; a change is a draft of the page, applied whole with the bottom bar. */
export function ServicesGroup({ records, runtimes, disabled, ...on }: ServicesGroupProps) {
  return (
    <SetSection
      title="服务"
      info="仅 SSH 与本机命令模式由应用托管启停。修改后须点击底部「应用」，生效后将自动重启对应服务与后台服务。更换服务地址将清除原有的访问令牌或 API Key。"
    >
      {SERVICES.map(([id, use]) => (
        <Service key={id} id={id} use={use} record={records[id]} runtime={runtimes[id]} disabled={disabled} {...on} />
      ))}
    </SetSection>
  );
}

type ServiceProps = Omit<ServicesGroupProps, 'records' | 'runtimes'> & { id: ServiceId; use: string; record: ServiceRecord; runtime: RuntimeService | null };

/** A card: name, who uses it, the lamp, start/stop and 接法 on its head; the fields of the 接法 picked, then its secret and test. */
function Service({ id, use, record, runtime, disabled, onStart, onStop, onRestart, onLogs }: ServiceProps) {
  const { model, ro, hl, diag } = useSettings();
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

  // The lamp and the run controls describe the saved record, which is what runs.
  const managed = record.mode === 'ssh' || record.mode === 'local';
  // A reply about another mode describes what ran before the last save.
  const rt = runtime?.mode === record.mode ? runtime : null;
  const kind = rt?.state?.kind;
  const live = kind != null && LIVE.has(kind);
  let lamp: ReactNode = null;
  if (record.mode === 'off') lamp = id === 'tts' ? null : <StatusLamp size="sm" state="stopped" label="未启用" />;
  else if (managed) {
    const [tone, text]: [VisualStateKey, string] = kind ? (STATE[kind] ?? ['idle', kind]) : ['idle', '未读取'];
    lamp = <StatusLamp size="sm" state={tone} label={text} />;
  } else if (id !== 'tts') {
    const reachable = rt?.reachable ?? null;
    lamp = reachable === null ? <StatusLamp size="sm" state="waiting" label="检测中" />
      : <StatusLamp size="sm" state={reachable ? 'ok' : 'broken'} label={reachable ? '可连接' : '连不上'} />;
  }
  const note = managed ? [rt?.state?.reason, rt?.detail].filter(Boolean).join(' │ ') : '';

  // The voice card: the provider picked, and the lamp of diag's voice beside it.
  const provider = model.value('voiceProvider');
  const known = VOICE_PROVIDERS.some((p) => p.value === provider);
  const remote = provider === 'gsv_remote';
  const [tone, text]: [VisualStateKey, string] = remote && record.mode === 'off' ? ['broken', '未填写地址'] : !diag.voice ? ['idle', '未读取'] : voiceLamp(diag.voice, null);
  const providerLamp = <StatusLamp size="sm" state={tone} label={text} />;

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
          {dirty && (
            <span className={rows.mark} data-k="draft">
              未应用 │ 当前：{MODE_LABEL[record.mode]}
            </span>
          )}
        </div>
        <div className={styles.ctl}>
          {lamp}
          {managed && rt?.pid != null && <span className={styles.pid}>PID {rt.pid}</span>}
          {managed && kind !== 'external' &&
            (live ? (
              <IconBtn icon="stop" label={`停止${name}`} disabled={disabled} disabledReason={OFF_REASON} onClick={() => onStop(id)} />
            ) : (
              <IconBtn icon="play" label={`启动${name}`} disabled={disabled || !rt} disabledReason={disabled ? OFF_REASON : '尚未读取状态'} onClick={() => onStart(id)} />
            ))}
          {managed && live && kind !== 'starting' && <IconBtn icon="refresh" label={`重启${name}`} disabled={disabled} disabledReason={OFF_REASON} onClick={() => onRestart(id)} />}
          {managed && <IconBtn icon="file" label={`${name}日志`} disabled={disabled} disabledReason={OFF_REASON} onClick={() => onLogs(id)} />}
          {(id !== 'tts' || remote) && (
            <GameSeg variant="setting" label={`${name} 连接方式`} value={id === 'tts' && draft.mode === 'off' ? '' : draft.mode} options={id === 'tts' ? TTS_MODES : MODES} disabled={disabled} onChange={(v) => put({ mode: v as ServiceMode })} />
          )}
        </div>
      </header>
      {note && <p className={styles.note}>{note}</p>}
      {(id === 'tts' || draft.mode !== 'off') && (
        <div className={styles.body}>
          {id === 'tts' && (
            <RadioDotGroup label={`${name}提供方`} id="set-voiceProvider" data-row="voiceProvider" data-nav-target="set-voiceProvider" className={[styles.providers, hl === 'voiceProvider' && rows.hl].filter(Boolean).join(' ')}>
              {VOICE_PROVIDERS.map((p, i) => {
                const on = provider === p.value;
                const [desc, info] = PROVIDER_USE[p.value] ?? [''];
                return (
                  <SetRow
                    key={p.value}
                    id={`voiceProvider.${p.value}`}
                    title={p.label}
                    desc={desc}
                    info={info}
                    control={
                      <>
                        {on && providerLamp}
                        <RadioDot label={p.label} checked={on} tabStop={known ? on : i === 0} disabled={ro} onSelect={() => model.set('voiceProvider', p.value)} />
                      </>
                    }
                  />
                );
              })}
            </RadioDotGroup>
          )}
          {draft.mode !== 'off' && (id !== 'tts' || remote) && (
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
              {id === 'tts' && <TtsSecretRows pending={dirty} />}
              {id === 'motion' && <MotionTokenRow pending={dirty} />}
              {id === 'mocap' && <MocapTokenRow pending={dirty} />}
              {id === 'llm' && <LlmSecretRows pending={dirty} />}
            </>
          )}
        </div>
      )}
    </section>
  );
}
