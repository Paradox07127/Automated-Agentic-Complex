import { useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { type PluginId, PLUGINS } from '../../../../../protocol/plugins/plugins.generated.mts';
import i18next from '../../../i18n';
import { knowsGsvMemory, memoryGibText } from '../../../bridge/platformText';
import { MOCAP_SERVICE } from '../../../../../protocol/ui-bridge/components.mts';
import { VOICE_ENGINE } from '../../../../../protocol/ui-bridge/components.mts';
import { SHOWCASE_ITEMS } from '../../../features/codex/showcase';
import { openHelp } from '../../../features/help';
import type { RuntimeChildState, RuntimeService } from '../../../bridge/runtimeSnapshot';
import type { VisualStateKey } from '../../../domain/states';
import { pluginKey, usePlugins } from '../../../shell/plugins';
import { voiceInterface, voiceLamp, VOICE_INTERFACES, type VoiceInterface } from '../../../domain/voiceState';
import { Btn, Field, Fold, IconBtn, Select, StatusTag, Switch, useCompact } from '../../../ui';
import { GameSeg } from '../../../ui/game';
import { useSettings } from '../ctx';
import { draftOf, problem, recordOf, serviceName, serviceRow, useCredentialAsk, useSaveService, type ServiceDraft, type ServiceRejected } from '../servicesDraft';
import { FirstUseLine, firstUse, saveChoice } from '../firstUse';
import { labelOf, usePluginsOn } from '../registry';
import { SetRow } from '../SetRow';
import { BreezeRows, breezeEstimate, useBreezeModels, useVoiceBase } from './BreezeModels';
import { ComponentLine, MocapServiceLine, noMocapVersion, setFirstUse, useFirstUses, useMissing, type Components } from './Components';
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

/** The 接法 a card offers; a `local` record is an address whose command, under 高级, the shell runs. */
type Connect = Exclude<ServiceMode, 'local'>;
const connectOf = (mode: ServiceMode): Connect => (mode === 'local' ? 'url' : mode);
const MODES: Connect[] = ['off', 'url'];
const MOCAP_MODES: Connect[] = ['off', 'app', 'url'];
const modeOptions = (modes: Connect[]) => modes.map((value) => ({ value, label: i18next.t(`settingsGroups:services.mode.${value}`) }));
const BUILTIN = 'builtin';
const builtinModes = () => [{ value: BUILTIN, label: i18next.t('settingsGroups:services.builtin') }, ...modeOptions(['url'])];
const gsvVariants = () => (['v5turbo', 'v5dev'] as const).map((value) => ({ value, label: i18next.t(`settingsGroups:services.variant.${value}`) }));

const STATE = {
  stopped: 'stopped',
  starting: 'waiting',
  running: 'ok',
  backoff: 'waiting',
  port_in_use: 'broken',
  failed: 'broken',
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
    if (item && inCard(item, id)) return null;
    const owner = OWNER.get(id);
    if (owner && !plugins[owner]) {
      const sw = pluginKey(owner);
      return i18next.t('settings:fold.service', { name: serviceName(id), plugin: labelOf(sw), group: i18next.t('common:nav.features') });
    }
    return id === 'llm' && !llmUsed ? i18next.t('settings:fold.llm', { name: serviceName(id) }) : null;
  };
  return (
    <>
      {ids.map((id) => {
        if (id === 'tts') return <VoiceCard key={id} records={records} runtimes={runtimes} disabled={disabled} components={components} {...on} />;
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

const REMOVED: ServiceDraft = { mode: 'off', url: '', command: '', cwd: '' };

/** One service's card: its record, or the fields typed over it until 保存. `onSaved` runs after 保存 saved them, `onRemove` after 移除 emptied the record. */
function useServiceCard(id: ServiceId, record: ServiceRecord, { disabled, unreachable = false, onSaved, onRemove }: { disabled: boolean; unreachable?: boolean; onSaved?: () => unknown; onRemove?: () => unknown }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const row = serviceRow(id);
  const name = serviceName(id);
  const saveRecord = useSaveService();
  const ask = useCredentialAsk();
  const [typed, setTyped] = useState<{ id: ServiceId; draft: ServiceDraft } | null>(null);
  const [refused, setRefused] = useState<ServiceRejected>();
  const [saving, setSaving] = useState(false);
  const saved = draftOf(record);
  const draft = typed?.id === id ? typed.draft : saved;
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const locked = disabled || saving;
  const why = problem(recordOf(draft), id);
  // Shown once the draft differs, so an untouched card is not red.
  const bad = (key: string) => (dirty && why?.[0] === key ? why[1] : refused?.field === key ? refused.message : undefined);
  /** What the fields of `of` hold, null for its record. */
  const hold = (next: ServiceDraft | null, of = id) => {
    setRefused(undefined);
    setTyped(next && { id: of, draft: next });
  };
  /** What the fields save: a voice interface that only runs at an address shows them while its record is off. */
  const next: ServiceDraft = draft.mode === 'off' ? { ...draft, mode: 'url' } : draft;
  const put = (patch: Partial<ServiceDraft>) => hold({ ...next, ...patch });
  /** Resolves whether the record was saved; refused, what was typed stays. */
  const save = async (next: ServiceDraft) => {
    hold(next);
    setSaving(true);
    const r = await saveRecord(id, next);
    setSaving(false);
    if (r.ok) hold(null);
    else setRefused(r.rejected);
    return r.ok;
  };
  /** Saves a record without fields to correct: refused, the card shows the saved one again. */
  const drop = async (next: ServiceDraft) => {
    const ok = await save(next);
    if (!ok) hold(null);
    return ok;
  };
  /** A mode with fields waits for 保存; 关闭 and 应用内置 have none and are saved at once. */
  const pickMode = (mode: Connect) => {
    if (mode === 'url') return connectOf(record.mode) === 'url' ? hold(null) : put({ mode });
    if (mode === record.mode) return hold(null);
    const go = () => drop({ ...saved, mode });
    if (record.mode === 'off' || record.mode === 'app') void go();
    else ask(id, go);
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

  const field = (key: 'url' | 'cwd' | 'command', placeholder?: string) => {
    const title = t(`services.field.${key}`);
    const fieldRow = (
      <SetRow
        id={`svc_${id}_${key}`}
        title={title}
        desc={bad(key)}
        descTone={bad(key) ? 'bad' : undefined}
        control={
          <>
            <Field
              label={t('services.fieldLabel', { name, title })}
              invalid={bad(key) != null}
              placeholder={placeholder}
              value={draft[key]}
              disabled={locked}
              spellCheck={false}
              onFocus={key === 'url' ? (e) => e.currentTarget.select() : undefined}
              onChange={(v) => put({ [key]: v })}
            />
            {key === 'url' && onRemove && record.mode !== 'off' && (
              <Btn variant="danger" tail="del" disabled={locked} disabledReason={t('shared.cantOperate')} onClick={() => ask(id, async () => (await drop(REMOVED)) && onRemove())}>
                {t('common:actions.remove')}
              </Btn>
            )}
            {key === 'url' && (
              <Btn loading={saving} disabled={disabled || (!dirty && next === draft)} onClick={() => void save(next).then((ok) => ok && onSaved?.())}>
                {t('common:actions.save')}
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
      {field('url', draft.mode === 'local' ? t('services.localUrlPlaceholder') : t('services.urlPlaceholder'))}
      <Fold key={id} id={`${row}_advanced`} label={t('services.advanced')} defaultOpen={record.mode === 'local'}>
        <SetRow
          id={`${row}_local`}
          title={t('services.mode.local')}
          control={<Switch checked={draft.mode === 'local'} label={t('services.fieldLabel', { name, title: t('services.mode.local') })} disabled={locked} onChange={(on) => put({ mode: on ? 'local' : 'url' })} />}
        />
        {draft.mode === 'local' && field('command')}
        {draft.mode === 'local' && field('cwd')}
      </Fold>
    </>
  );
  return { row, name, dirty, draft, locked, hold, pickMode, fields };
}

function useRun(id: ServiceId, record: ServiceRecord, runtime: RuntimeService | null, { disabled, onRun, onLogs }: RunProps, pluginOff = false) {
  const { t } = useTranslation('settingsGroups');
  const name = serviceName(id);
  const offReason = t('shared.cantOperate');
  // The lamp and the run controls describe the saved record, which is what runs.
  const runs = record.mode === 'local';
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
      {managed &&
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

function Card({ row, name, use, ctl, note, children }: { row: string; name: string; use: string; ctl: ReactNode; note: string; children?: ReactNode }) {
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
  const { row, name, dirty, draft, locked, pickMode, fields } = useServiceCard(id, record, { disabled: run.disabled, unreachable });
  const { managed, rt, controls, note } = useRun(id, record, runtime, run, pluginOff);
  // 关闭 already shows on the 接法 segments, so an off service has no lamp.
  let lamp: ReactNode = null;
  if (dirty) lamp = <StatusTag state="waiting" label={t('services.unsaved')} />;
  else if (record.mode !== 'off' && pluginOff)
    lamp = savedOn[owner!] ? <StatusTag state="waiting" label={t('shared.restartToApply')} /> : <StatusTag state="stopped" label={t('services.pluginOff')} />;
  else if (record.mode === 'app') {
    const there = components?.body?.store.installed.some((c) => c.id === MOCAP_SERVICE);
    if (there !== undefined) lamp = <StatusTag state={there ? 'ok' : 'idle'} label={there ? t('services.installed') : t('services.notInstalled')} />;
  } else if (record.mode !== 'off' && !managed) {
    const reachable = rt?.reachable ?? null;
    lamp = reachable === null ? <StatusTag state="waiting" label={t('services.checking')} />
      : <StatusTag state={reachable ? 'ok' : 'broken'} label={reachable ? t('services.reachable') : t('services.unreachable')} />;
  }
  const connect = <GameSeg label={t('services.connectMode', { name })} value={connectOf(draft.mode)} options={modeOptions(id === 'mocap' ? MOCAP_MODES : MODES)} disabled={locked} onChange={(v) => pickMode(v as Connect)} />;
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
        {(lamp || managed || (record.mode === 'local' && run.onLogs)) && (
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

type VoiceCardProps = RunProps & Pick<ServicesGroupProps, 'records' | 'runtimes' | 'components'>;

function VoiceCard({ records, runtimes, components, ...run }: VoiceCardProps) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro, diag, goPage } = useSettings();
  const saved = model.value('voiceProvider');
  // The provider picked and not saved yet: on its way, or its service's fields wait for 保存, which saves the record before it.
  const [held, setHeld] = useState<string | null>(null);
  const provider = held ?? saved;
  const picked = voiceInterface(provider);
  const via = picked ? VOICES[picked] : null;
  const builtIn = via != null && provider === via.builtin;
  const voiceOn = usePlugins().voice;
  const b = useBreezeModels(voiceOn);
  const base = useVoiceBase(voiceOn);
  const id = via && !builtIn ? via.service : null;
  const service = via?.service ?? 'tts';
  const record = records[service];
  const card = useServiceCard(service, record, {
    disabled: run.disabled,
    onSaved: () => held && speak(held),
    // An interface that also runs built in goes back to it, so she keeps a voice that works.
    onRemove: () => via?.builtin && setProvider(via.builtin),
  });
  const locked = card.locked || (held !== null && !card.dirty);
  const runState = useRun(service, record, (id && runtimes[id]) ?? null, run, !voiceOn);

  // diag.voice is the engine that runs, which one not saved, or saved but not restarted into, is not.
  const waiting = model.restarting.includes('voiceProvider');
  const [tone, text]: [VisualStateKey, string] = id && card.dirty ? ['waiting', t('services.unsaved')] : id && record.mode === 'off' ? ['broken', t('services.noUrl')] : waiting ? ['waiting', t('shared.restartToApply')]
    : !diag.voice ? ['idle', t('shared.unread')]
    : picked === 'breeze' && diag.voice.reason === 'breeze_model_absent' ? ['waiting', t('breeze.noModel')]
    : voiceLamp(diag.voice, null);
  const client = useQueryClient();
  const speak = async (v: string) => {
    setHeld(v);
    await model.set('voiceProvider', v);
    setHeld(null);
  };
  const setProvider = (v: string) => {
    if (v !== VOICES.gsv.builtin) return speak(v);
    return firstUse(VOICE_ENGINE, model.ask, () => speak(v), () => saveChoice(client, { voiceProvider: v }, labelOf('voiceProvider')), ownServer);
  };
  /** Speaks through `i`'s service: at once when it has a record, else once its fields are saved. */
  const useService = (i: VoiceInterface) => {
    const next = VOICES[i];
    const own = records[next.service];
    if (own.mode !== 'off') return void speak(next.provider);
    setHeld(next.provider === saved ? null : next.provider);
    card.hold({ ...draftOf(own), mode: 'url' }, next.service);
  };
  const ownServer = (
    <Btn
      variant="link"
      size="sm"
      onClick={() => {
        model.ask(null);
        setFirstUse(VOICE_ENGINE, null);
        useService('gsv');
      }}
    >
      {t('components.firstUse.ownServer')}
    </Btn>
  );
  const pick = (i: VoiceInterface) => {
    if (picked && via?.builtin) localStorage.setItem(LAST_RUN, JSON.stringify({ ...lastRuns(), [picked]: provider }));
    card.hold(null);
    const next = VOICES[i];
    if (next.builtin && (lastRuns()[i] === next.builtin || records[next.service].mode === 'off')) void setProvider(next.builtin);
    else useService(i);
  };

  const modeValue = builtIn ? BUILTIN : card.draft.mode !== 'off' ? 'url' : '';
  const setMode = (v: string) => {
    if (!via) return;
    if (v === BUILTIN) {
      card.hold(null);
      return void setProvider(via.builtin!);
    }
    if (record.mode !== 'off' && via.provider !== saved) {
      card.hold(null);
      return void speak(via.provider);
    }
    if (builtIn) setHeld(via.provider === saved ? null : via.provider);
    card.pickMode('url');
  };
  const label = VOICE_INTERFACES.find((i) => i.value === picked)?.label ?? '';
  const engineJob = useFirstUses((s) => s[VOICE_ENGINE]?.job);
  const engineMissing = useMissing(VOICE_ENGINE);
  const engine = components?.rows.find((r) => r.id === VOICE_ENGINE);
  // A built-in engine's memory; an interface not picked would run built in while its service has no 接法.
  const estimate = (i: VoiceInterface): string | null => {
    const inEngine = i === picked ? builtIn : records[VOICES[i].service].mode === 'off';
    const gib = !inEngine ? null : i === 'breeze' ? breezeEstimate(b.models) : i === 'gsv' && knowsGsvMemory() ? GSV_SPEAKING_GIB : null;
    return gib === null ? null : memoryGibText(gib);
  };

  const runMode = via?.builtin && (
    <SetRow
      id="voiceMode"
      title={t('services.runMode')}
      desc={i18next.t('settings:rowDesc.voiceMode')}
      control={
        <GameSeg
          label={t('services.runModeOf', { name: label })}
          value={modeValue}
          options={builtinModes()}
          disabled={locked}
          onChange={setMode}
        />
      }
    />
  );
  const how = (
    <>
      <FirstUseLine id={VOICE_ENGINE} missing={provider === 'gsv_cpp' && engineMissing} onChoose={() => void setProvider(VOICES.gsv.builtin!)}>
        {!engineJob && ownServer}
      </FirstUseLine>
      <BreezeRows b={b} v={base} breeze={provider === 'breeze_cpp'} local={provider === 'breeze_cpp' || provider === 'gsv_cpp'} sounds={picked === 'breeze'} voiceOn={voiceOn} gsvEstimate={estimate('gsv')} disabled={run.disabled} />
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
      {id && (!via?.builtin || card.draft.mode !== 'off') && (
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
          {card.draft.mode !== 'off' && <TtsSecretRows key={`${id} ${record.url}`} pending={card.dirty || held !== null} waiting={waiting} service={id} />}
        </>
      )}
    </>
  );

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
            disabled={ro || locked}
            onChange={(v) => v !== picked && pick(v as VoiceInterface)}
          />
        }
      />
      <div className={styles.state}>
        <StatusTag wrap state={tone} label={text} />
        {est && <span className={styles.est}>{est}</span>}
        {id && runState.controls}
      </div>
      {id && runState.note && <p className={styles.stateNote}>{runState.note}</p>}
      {runMode}
      {how}
    </section>
  );
}
