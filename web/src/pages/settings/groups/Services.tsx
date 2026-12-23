import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { type PluginId, PLUGINS } from '../../../../../protocol/plugins/plugins.generated.mts';
import i18next from '../../../i18n';
import { knowsGsvMemory, memoryGibText } from '../../../bridge/platformText';
import { MOCAP_SERVICE } from '../../../bridge/components';
import { SHOWCASE_ITEMS } from '../../../features/codex/showcase';
import { openHelp } from '../../../features/help';
import type { RuntimeChildState, RuntimeService } from '../../../bridge/runtimeSnapshot';
import type { VisualStateKey } from '../../../domain/states';
import { pluginKey, usePlugins } from '../../../shell/plugins';
import { voiceInterface, voiceLamp, VOICE_INTERFACES, type VoiceInterface } from '../../../domain/voiceState';
import { Btn, Field, IconBtn, InfoTip, RadioDot, Select, StatusTag, Table, TableCell, TableHead, TableRow, useCompact } from '../../../ui';
import { GameSeg } from '../../../ui/game';
import { useSettings } from '../ctx';
import { draftOf, problem, recordOf, SERVICE_NAME, serviceRow, type ServiceDraft } from '../servicesDraft';
import { FirstUseLine, firstUse, saveChoice } from '../firstUse';
import { groupLabel, groupOf, labelOf, usePluginsOn } from '../registry';
import { SetRow } from '../SetRow';
import { BreezeRows, breezeEstimate, useBreezeModels, useVoiceBase } from './BreezeModels';
import { ComponentLine, MocapServiceLine, noMocapVersion, setFirstUse, useFirstUses, useMissing, VOICE_ENGINE, type Components } from './Components';
import { LlmSecretRows, MocapTokenRow, MotionTokenRow } from './ServiceSecrets';
import { TtsSecretRows } from './SpeakService';
import type { ServiceId, ServiceMode, ServiceRecord } from '../../../../../protocol/ui-bridge/shell.mts';
import band from '../band.module.css';
import rows from '../rows.module.css';
import styles from './Services.module.css';

export type ServiceAct = 'start' | 'stop' | 'restart';

interface ServicesGroupProps {
  ids: readonly ServiceCard[];
  records: Record<ServiceId, ServiceRecord>;
  runtimes: Readonly<Partial<Record<ServiceId, RuntimeService | null>>>;
  onRun: (act: ServiceAct, id: ServiceId) => void;
  onLogs?: (id: ServiceId) => void;
  disabled: boolean;
  components?: Components;
}

const SERVICES = ['tts', 'motion', 'mocap', 'llm'] as const;

export type ServiceCard = (typeof SERVICES)[number];

const MODES: ServiceMode[] = ['off', 'url', 'ssh', 'local'];
const MOCAP_MODES: ServiceMode[] = ['off', 'app', 'url', 'ssh', 'local'];
/** A voice interface's service has no 关闭: picking another interface stops using it. */
const SERVICE_MODES = MODES.filter((m) => m !== 'off');
const modeLabel = (mode: ServiceMode) => i18next.t(`settingsGroups:services.mode.${mode}`);
const modeOptions = (modes: ServiceMode[]) => modes.map((value) => ({ value, label: modeLabel(value) }));
const BUILTIN = 'builtin';
const builtinModes = () => [{ value: BUILTIN, label: i18next.t('settingsGroups:services.builtin') }, ...modeOptions(SERVICE_MODES)];
const gsvVariants = () => (['v5turbo', 'v5dev'] as const).map((value) => ({ value, label: i18next.t(`settingsGroups:services.variant.${value}`) }));

const STATE = {
  stopped: 'stopped',
  starting: 'waiting',
  running: 'ok',
  backoff: 'waiting',
  port_in_use: 'broken',
  failed: 'broken',
  external: 'ok',
} as const satisfies Record<RuntimeChildState, VisualStateKey>;
/** The plug-in a service serves; with it off the shell neither runs nor checks the service. */
const OWNER = new Map<string, PluginId>(PLUGINS.flatMap((p) => p.required_services.map((s) => [s, p.id] as const)));

const GUIDE = new Map<string, string>(SHOWCASE_ITEMS.flatMap((s) => (s.guideEntryId ? [[s.id, s.guideEntryId] as const] : [])));

/** Rows inside a card other than its own `svc_<id>_…` fields. */
const CARD_OF: Readonly<Record<string, ServiceId>> = { motionBackend: 'motion', motionAmbient: 'motion', motionSteps: 'motion', motionTextWeight: 'motion', motionPathWeight: 'motion', motionToken: 'motion', mocapToken: 'mocap' };
const inCard = (row: string, id: ServiceId) => row === serviceRow(id) || row.startsWith(`${serviceRow(id)}_`) || CARD_OF[row] === id;

type VoiceService = 'tts' | 'tts_api' | 'tts_openai' | 'tts_breeze';
/** Each voice interface's service, the provider that speaks through it, and the built-in engine's provider where it has one. */
const VOICES: Record<VoiceInterface, { service: VoiceService; provider: string; builtin?: string }> = {
  breeze: { service: 'tts_breeze', provider: 'breeze_api', builtin: 'breeze_cpp' },
  gsv: { service: 'tts_api', provider: 'gsv_api', builtin: 'gsv_cpp' },
  openai: { service: 'tts_openai', provider: 'openai_speech' },
  sync: { service: 'tts', provider: 'gsv_remote' },
};
const LAST_RUN = 'ef.settings.voiceRunMode';
const lastRuns = (): Partial<Record<VoiceInterface, string>> => JSON.parse(localStorage.getItem(LAST_RUN) ?? '{}') as Partial<Record<VoiceInterface, string>>;
/** Built-in GPT-SoVITS' graphics memory while it speaks on Windows (plan §3.6); not measured on macOS yet. */
const GSV_SPEAKING_GIB = 2.7;

export function ServicesGroup({ ids, records, runtimes, disabled, components, ...on }: ServicesGroupProps) {
  const { t } = useTranslation('settingsGroups');
  const { model, item } = useSettings();
  // A feature saved on opens its card before the restart, as its band does.
  const { plugins } = usePluginsOn();
  // The compatible API is Pi's only, and a service still set up keeps its card for its run controls.
  const llmUsed = (model.value('kernel') === 'pi' && model.value('svc') === 'compatible') || records.llm.mode !== 'off';
  const folded = (id: ServiceId): string | null => {
    if ((item && inCard(item, id)) || serviceRow(id) in model.draft) return null;
    const owner = OWNER.get(id);
    if (owner && !plugins[owner]) {
      const sw = pluginKey(owner);
      return i18next.t('settings:fold.service', { name: SERVICE_NAME[id], plugin: labelOf(sw), group: groupLabel(groupOf(sw)!) });
    }
    return id === 'llm' && !llmUsed ? i18next.t('settings:fold.llm', { name: SERVICE_NAME[id] }) : null;
  };
  return (
    <>
      {ids.map((id) => {
        if (id === 'tts') return <VoiceCard key={id} use={t(`services.use.${id}`)} records={records} runtimes={runtimes} disabled={disabled} components={components} {...on} />;
        const fold = folded(id);
        return fold ? (
          <div key={id} id={`set-${serviceRow(id)}`} className={band.fold} data-row={serviceRow(id)} data-nav-target={`set-${serviceRow(id)}`}>
            {fold}
          </div>
        ) : (
          <Service key={id} id={id} use={t(`services.use.${id}`)} record={records[id]} runtime={runtimes[id] ?? null} disabled={disabled} components={components} {...on} />
        );
      })}
    </>
  );
}

type RunProps = Pick<ServicesGroupProps, 'onRun' | 'onLogs' | 'disabled'>;
type ServiceProps = RunProps & { id: ServiceId; use: string; record: ServiceRecord; runtime: RuntimeService | null; components?: Components };

const REMOVED: ServiceDraft = { mode: 'off', url: '', ssh_host: '', start_script: '', command: '', cwd: '' };

/** `onRemove`: the address row has 移除, which drafts the record empty (the shell drops its token as it saves that), then calls it. */
function useServiceDraft(id: ServiceId, record: ServiceRecord, disabled: boolean, unreachable = false, onRemove?: () => unknown) {
  const { t } = useTranslation('settingsGroups');
  const { model } = useSettings();
  const row = serviceRow(id);
  const name = SERVICE_NAME[id];
  const held = model.draft[row];
  const dirty = typeof held === 'string';
  const draft: ServiceDraft = dirty ? (JSON.parse(held) as ServiceDraft) : draftOf(record);
  const why = problem(recordOf(draft), id);
  // A refusal describes the draft it was given: an edit after it drops it.
  const [refusal, setRefusal] = useState({ of: model.rejected[row], held });
  if (refusal.of !== model.rejected[row]) setRefusal({ of: model.rejected[row], held });
  const refused = refusal.held === held ? refusal.of : undefined;
  // Shown once the draft differs, so an untouched card is not red.
  const bad = (key: string) => (dirty && why?.[0] === key ? why[1] : refused?.field === key ? refused.message : undefined);
  const put = (patch: Partial<ServiceDraft>) => {
    const next = { ...draft, ...patch };
    model.setDraft(({ [row]: _old, ...rest }) => (JSON.stringify(next) === JSON.stringify(draftOf(record)) ? rest : { ...rest, [row]: JSON.stringify(next) }));
  };
  const guide = GUIDE.get(OWNER.get(id) ?? '');
  const silent = !dirty && unreachable;
  const urlNote = (silent || (guide && bad('url') != null && !draft.url.trim())) && (
    <p className={styles.stateNote}>
      {silent && t('shared.testFailNote.unreachable')}
      {silent && guide && ' '}
      {guide && (
        <Btn variant="link" onClick={() => openHelp({ entryId: guide })}>
          {i18next.t('settings:featureBoard.guide')}
        </Btn>
      )}
    </p>
  );

  const field = (key: 'url' | 'ssh_host' | 'start_script' | 'cwd' | 'command', placeholder?: string, hint?: string) => {
    const title = t(`services.field.${key}`);
    const fieldRow = (
      <SetRow
        id={`svc_${id}_${key}`}
        title={title}
        desc={bad(key) ?? hint}
        descTone={bad(key) ? 'bad' : undefined}
        control={
          <>
            <Field
              label={t('services.fieldLabel', { name, title })}
              invalid={bad(key) != null}
              placeholder={placeholder}
              value={draft[key]}
              disabled={disabled}
              spellCheck={false}
              onFocus={key === 'url' ? (e) => e.currentTarget.select() : undefined}
              onChange={(v) => put({ [key]: v })}
            />
            {key === 'url' && onRemove && record.mode !== 'off' && (
              <Btn variant="danger" tail="del" disabled={disabled} disabledReason={t('shared.cantOperate')} onClick={() => { put(REMOVED); onRemove(); }}>
                {i18next.t('common:actions.remove')}
              </Btn>
            )}
          </>
        }
      >
        {key === 'url' && urlNote}
      </SetRow>
    );
    return key === 'url' ? <div className={styles.wideField}>{fieldRow}</div> : fieldRow;
  };
  const fields = (
    <>
      {field('url', draft.mode === 'url' ? t('services.urlPlaceholder') : t('services.localUrlPlaceholder'), draft.mode === 'ssh' ? t('services.sshUrlHint') : undefined)}
      {draft.mode === 'ssh' && (
        <>
          {field('ssh_host')}
          {field('start_script')}
        </>
      )}
      {draft.mode === 'local' && (
        <>
          {field('command')}
          {field('cwd')}
        </>
      )}
    </>
  );
  return { row, name, dirty, draft, put, fields };
}

function useRun(id: ServiceId, record: ServiceRecord, runtime: RuntimeService | null, { disabled, onRun, onLogs }: RunProps, pluginOff = false) {
  const { t } = useTranslation('settingsGroups');
  const name = SERVICE_NAME[id];
  const offReason = t('shared.cantOperate');
  // The lamp and the run controls describe the saved record, which is what runs.
  const runs = record.mode === 'ssh' || record.mode === 'local';
  const managed = runs && !pluginOff;
  // A reply about another mode describes what ran before the last save.
  const rt = runtime?.mode === record.mode ? runtime : null;
  const kind = rt?.state?.kind;
  const live = kind === 'running' || kind === 'starting' || kind === 'backoff';
  const note = managed ? [rt?.state?.reason, rt?.detail].filter(Boolean).join(' │ ') : '';
  const controls = (
    <>
      {managed && <StatusTag state={kind ? STATE[kind] : 'idle'} label={kind ? t(`services.state.${kind}`) : t('shared.unread')} />}
      {managed && rt?.pid != null && <span className={styles.pid}>PID {rt.pid}</span>}
      {managed && kind !== 'external' &&
        (live ? (
          <IconBtn icon="stop" label={t('services.stop', { name })} disabled={disabled} disabledReason={offReason} onClick={() => onRun('stop', id)} />
        ) : (
          <IconBtn icon="play" label={t('services.start', { name })} disabled={disabled || !rt} disabledReason={disabled ? offReason : t('services.notReadState')} onClick={() => onRun('start', id)} />
        ))}
      {managed && live && kind !== 'starting' && <IconBtn icon="refresh" label={t('services.restart', { name })} disabled={disabled} disabledReason={offReason} onClick={() => onRun('restart', id)} />}
      {runs && onLogs && <IconBtn icon="file" label={t('services.logs', { name })} disabled={disabled} disabledReason={offReason} onClick={() => onLogs(id)} />}
    </>
  );
  return { managed, rt, controls, note };
}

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

function Service({ id, use, record, runtime, components, ...run }: ServiceProps) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const compact = useCompact();
  const plugins = usePlugins();
  const savedOn = usePluginsOn().plugins;
  const owner = OWNER.get(id);
  const pluginOff = owner !== undefined && !plugins[owner];
  const unreachable = !pluginOff && record.mode === 'url' && runtime?.mode === 'url' && runtime.reachable === false;
  const { row, name, dirty, draft, put, fields } = useServiceDraft(id, record, run.disabled, unreachable);
  const { managed, rt, controls, note } = useRun(id, record, runtime, run, pluginOff);
  // 关闭 already shows on the 接法 segments, so an off service has no lamp.
  let lamp: ReactNode = null;
  if (record.mode !== 'off' && pluginOff)
    lamp = savedOn[owner!] ? <StatusTag state="waiting" label={t('shared.restartToApply')} /> : <StatusTag state="stopped" label={t('services.pluginOff')} />;
  else if (record.mode === 'app') {
    const there = components?.body?.store.installed.some((c) => c.id === MOCAP_SERVICE);
    if (there !== undefined) lamp = <StatusTag state={there ? 'ok' : 'idle'} label={there ? t('services.installed') : t('services.notInstalled')} />;
  } else if (record.mode !== 'off' && !managed) {
    const reachable = rt?.reachable ?? null;
    lamp = reachable === null ? <StatusTag state="waiting" label={t('services.checking')} />
      : <StatusTag state={reachable ? 'ok' : 'broken'} label={reachable ? t('services.reachable') : t('services.unreachable')} />;
  }
  const connect = <GameSeg label={t('services.connectMode', { name })} value={draft.mode} options={modeOptions(id === 'mocap' ? MOCAP_MODES : MODES)} disabled={run.disabled} onChange={(v) => put({ mode: v as ServiceMode })} />;
  const body = draft.mode !== 'off' && (
    <>
      {draft.mode === 'app' ? components && <MocapServiceLine c={components} /> : fields}
      {/* Keyed by the saved record: a test result, a typed token and the read belong to the service it names. */}
      {id === 'motion' && <MotionTokenRow key={JSON.stringify(record)} pending={dirty} configured={record.mode !== 'off'} />}
      {id === 'mocap' && <MocapTokenRow key={JSON.stringify(record)} pending={dirty} app={draft.mode === 'app'} unpublished={components?.body != null && noMocapVersion(components.body)} />}
      {id === 'llm' && <LlmSecretRows pending={dirty} record={record} />}
    </>
  );
  if (compact)
    return (
      <>
        <SetRow id={row} title={name} desc={use} control={connect} />
        {(lamp || managed || ((record.mode === 'ssh' || record.mode === 'local') && run.onLogs)) && (
          <div className={styles.state}>
            {lamp}
            {controls}
          </div>
        )}
        {note && <p className={styles.stateNote}>{note}</p>}
        {body}
      </>
    );
  return (
    <Card
      row={row}
      name={name}
      use={use}
      mark={dirty ? t('services.draftMark', { mode: modeLabel(record.mode) }) : null}
      note={note}
      ctl={
        <>
          {lamp}
          {controls}
          {connect}
        </>
      }
    >
      {body && <div className={styles.body}>{body}</div>}
    </Card>
  );
}

type VoiceCardProps = RunProps & Pick<ServicesGroupProps, 'records' | 'runtimes' | 'components'> & { use: string };

function VoiceCard({ use, records, runtimes, components, ...run }: VoiceCardProps) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro, hl, diag, goPage } = useSettings();
  const compact = useCompact();
  // An interface that also runs built in goes back to it when its service's address is removed, so 应用 keeps a voice that works.
  const removed = () => via?.builtin && setProvider(via.builtin);
  const cards: Record<VoiceService, ReturnType<typeof useServiceDraft>> = {
    tts: useServiceDraft('tts', records.tts, run.disabled, false, removed),
    tts_api: useServiceDraft('tts_api', records.tts_api, run.disabled, false, removed),
    tts_openai: useServiceDraft('tts_openai', records.tts_openai, run.disabled, false, removed),
    tts_breeze: useServiceDraft('tts_breeze', records.tts_breeze, run.disabled, false, removed),
  };
  const provider = model.value('voiceProvider');
  const picked = voiceInterface(provider);
  const via = picked ? VOICES[picked] : null;
  const builtIn = via != null && provider === via.builtin;
  const voiceOn = usePlugins().voice;
  const b = useBreezeModels(voiceOn);
  const base = useVoiceBase(voiceOn);
  const id = via && !builtIn ? via.service : null;
  const card = id ? cards[id] : null;
  const record = id ? records[id] : null;
  const runState = useRun(id ?? 'tts', record ?? records.tts, (id && runtimes[id]) ?? null, run, !voiceOn);

  // diag.voice is the engine that runs, which a switch not applied, or saved but not restarted into, is not.
  const drafted = 'voiceProvider' in model.draft;
  const waiting = 'voiceProvider' in model.pending;
  const typed = record?.mode === 'off' && card?.dirty === true && card.draft.url.trim() !== '';
  const [tone, text]: [VisualStateKey, string] = drafted || typed ? ['waiting', t('kernelCard.notApplied')] : record?.mode === 'off' ? ['broken', t('services.noUrl')] : waiting ? ['waiting', t('shared.restartToApply')]
    : !diag.voice ? ['idle', t('shared.unread')]
    : picked === 'breeze' && diag.voice.reason === 'breeze_model_absent' ? ['waiting', t('breeze.noModel')]
    : voiceLamp(diag.voice, null);
  // The provider is a draft of the page, applied after its service's record, so 撤销 or a refused 应用 keeps the engine that works.
  // Leaving it drops the draft of every other unsaved service, whose fields are no longer shown.
  const draftProvider = (v: string) => {
    const others = Object.values(VOICES).filter((x) => x.provider !== v).map((x) => x.service);
    const left = new Set(others.filter((s) => records[s].mode === 'off').map(serviceRow));
    model.setDraft(({ voiceProvider: _old, ...rest }) => {
      const kept = Object.fromEntries(Object.entries(rest).filter(([row]) => !left.has(row)));
      return v !== model.vals.voiceProvider ? { ...kept, voiceProvider: v } : kept;
    });
    // A service left with its address emptied, whose fields no longer show, is saved with no 接法 rather than refused unseen.
    for (const s of others) {
      const c = cards[s];
      if (records[s].mode !== 'off' && c.dirty && c.draft.mode !== 'off' && !c.draft.url.trim()) c.put({ mode: 'off' });
    }
  };
  const ownServer = (
    <Btn
      variant="link"
      size="sm"
      onClick={() => {
        model.ask(null);
        setFirstUse(VOICE_ENGINE, null);
        draftProvider(VOICES.gsv.provider);
        cards.tts_api.put({ mode: 'url' });
      }}
    >
      {t('components.firstUse.ownServer')}
    </Btn>
  );
  const setProvider = (v: string) => {
    if (v !== VOICES.gsv.builtin) return draftProvider(v);
    void firstUse(VOICE_ENGINE, model.ask, () => draftProvider(v), () => saveChoice({ voiceProvider: v }, labelOf('voiceProvider')), ownServer);
  };
  const pick = (i: VoiceInterface) => {
    if (picked && via?.builtin) localStorage.setItem(LAST_RUN, JSON.stringify({ ...lastRuns(), [picked]: provider }));
    const next = VOICES[i];
    const own = cards[next.service];
    const v = next.builtin && (lastRuns()[i] === next.builtin || own.draft.mode === 'off') ? next.builtin : next.provider;
    setProvider(v);
    // An interface with no built-in engine runs only on its service: its address shows, and 应用 checks it before the switch.
    if (!next.builtin && v !== model.vals.voiceProvider && own.draft.mode === 'off') own.put({ mode: 'url' });
  };

  const modeValue = builtIn ? BUILTIN : card && card.draft.mode !== 'off' ? card.draft.mode : '';
  const setMode = (v: string) => {
    if (!via) return;
    if (v === BUILTIN) return setProvider(via.builtin!);
    if (builtIn) setProvider(via.provider);
    cards[via.service].put({ mode: v as ServiceMode });
  };
  const label = VOICE_INTERFACES.find((i) => i.value === picked)?.label ?? '';
  const engineJob = useFirstUses((s) => s[VOICE_ENGINE]?.job);
  const engineMissing = useMissing(VOICE_ENGINE);
  const engine = components?.rows.find((r) => r.id === VOICE_ENGINE);
  // A built-in engine's memory; an interface not picked would run built in while its service has no 接法.
  const estimate = (i: VoiceInterface): string | null => {
    const inEngine = i === picked ? builtIn : cards[VOICES[i].service].draft.mode === 'off';
    const gib = !inEngine ? null : i === 'breeze' ? breezeEstimate(b.models) : i === 'gsv' && knowsGsvMemory() ? GSV_SPEAKING_GIB : null;
    return gib === null ? null : memoryGibText(gib);
  };

  const mark = card?.dirty && record ? t('services.draftMark', { mode: modeLabel(record.mode) }) : null;
  const runMode = via && (
    <SetRow
      id="voiceMode"
      title={t('services.runMode')}
      desc={i18next.t('settings:rowDesc.voiceMode')}
      control={
        <GameSeg
          label={t('services.runModeOf', { name: label })}
          value={modeValue}
          options={via.builtin ? builtinModes() : modeOptions(SERVICE_MODES)}
          disabled={run.disabled || model.applying}
          onChange={setMode}
        />
      }
    />
  );
  const how = (
    <>
      <FirstUseLine id={VOICE_ENGINE} missing={provider === 'gsv_cpp' && engineMissing} onChoose={() => setProvider(VOICES.gsv.builtin!)}>
        {!engineJob && ownServer}
      </FirstUseLine>
      <BreezeRows b={b} v={base} breeze={provider === 'breeze_cpp'} sounds={picked === 'breeze'} voiceOn={voiceOn} gsvEstimate={estimate('gsv')} disabled={run.disabled} />
      {provider === 'gsv_cpp' && (
        <>
          {engine && components && !engineMissing && <ComponentLine c={components} row={engine} info={t('services.engineInfo')} />}
          <SetRow
            id="gsvVariant"
            title={labelOf('gsvVariant')}
            desc={t('services.gsvVariant.desc')}
            info={t('services.gsvVariant.info')}
            control={<GameSeg label={labelOf('gsvVariant')} value={String(model.value('gsvVariant'))} options={gsvVariants()} disabled={ro} onChange={(v) => model.set('gsvVariant', v)} />}
          />
        </>
      )}
      {card && id && card.draft.mode !== 'off' && (
        <>
          {card.fields}
          {/* The voice on this interface is chosen per character, on her 声线. */}
          {picked === 'openai' && !waiting && diag.voice?.reason === 'unsupported:no_openai_voice' && (
            <SetRow
              id="openaiVoice"
              title={t('services.openaiVoice.title')}
              desc={t('services.openaiVoice.desc')}
              control={
                <Btn go onClick={() => goPage({ page: 'character', pane: 'voice', row: 'voice_openai_voice', focus: 'set-voice_openai_voice' })}>
                  {t('services.openaiVoice.choose')}
                </Btn>
              }
            />
          )}
          <TtsSecretRows key={`${id} ${record?.url ?? ''}`} pending={card.dirty || drafted} waiting={waiting} service={id} />
        </>
      )}
    </>
  );

  if (compact) {
    const est = picked && estimate(picked);
    return (
      <section id={`set-${serviceRow('tts')}`} aria-label={t('services.voice')} data-row={serviceRow('tts')} data-nav-target={`set-${serviceRow('tts')}`}>
        <SetRow
          id="voiceProvider"
          title={labelOf('voiceProvider')}
          desc={picked ? t(`services.interface.${picked}`) : undefined}
          info={t('breeze.estimateInfo')}
          control={
            <Select
              label={t('services.interfaceLabel')}
              value={picked ?? ''}
              options={VOICE_INTERFACES.map((i) => ({ value: i.value, label: i.label }))}
              disabled={ro || model.applying}
              onChange={(v) => v !== picked && pick(v as VoiceInterface)}
            />
          }
        />
        <div className={styles.state}>
          <StatusTag state={tone} label={text} />
          {est && <span className={styles.est}>{est}</span>}
          {mark && (
            <span className={rows.mark} data-k="draft">
              {mark}
            </span>
          )}
          {id && runState.controls}
        </div>
        {id && runState.note && <p className={styles.stateNote}>{runState.note}</p>}
        {runMode}
        {how}
      </section>
    );
  }

  return (
    <Card row={serviceRow('tts')} name={t('services.voice')} use={use} mark={mark} note={id ? runState.note : ''} ctl={id ? runState.controls : null}>
      <div className={styles.body}>
        <div id="set-voiceProvider" data-row="voiceProvider" data-nav-target="set-voiceProvider" className={hl === 'voiceProvider' ? rows.hl : undefined}>
          <Table
            label={t('services.interfaceLabel')}
            selected={picked}
            // 应用 saves the provider it started with; a pick while it runs would be overwritten.
            onSelect={(v) => !ro && !model.applying && v !== picked && pick(v as VoiceInterface)}
            head={
              <TableHead>
                <TableCell head />
                <TableCell head>
                  {t('services.table.interface')} <InfoTip>{t('breeze.estimateInfo')}</InfoTip>
                </TableCell>
                <TableCell head>{t('services.table.desc')}</TableCell>
                <TableCell head>{t('shared.table.status')}</TableCell>
              </TableHead>
            }
          >
            {VOICE_INTERFACES.map((i) => {
              const on = picked === i.value;
              const est = estimate(i.value);
              return (
                <TableRow key={i.value} id={i.value}>
                  <TableCell>
                    <RadioDot size="sm" checked={on} label={i.label} disabled={ro || model.applying} />
                  </TableCell>
                  <TableCell>
                    {i.label}
                    {est && <span className={styles.est}>{est}</span>}
                  </TableCell>
                  <TableCell>{t(`services.interface.${i.value}`)}</TableCell>
                  <TableCell>{on && <StatusTag state={tone} label={text} />}</TableCell>
                </TableRow>
              );
            })}
          </Table>
        </div>
        {runMode}
        {how}
      </div>
    </Card>
  );
}
