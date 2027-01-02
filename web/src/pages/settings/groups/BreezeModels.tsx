import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import {
  activateVoiceModel, cancelRecognizerModel, cancelVoiceBase, cancelVoiceModel, del, deleteRecognizerModel, downloadRecognizerModel, downloadVoiceModel, importVoiceBase, post, readRecognizerModel, readVoiceBase, readVoiceModels, retryVoiceBase, seg,
} from '../../../bridge/agentd';
import { hasCardMemory, memoryGibText } from '../../../bridge/platformText';
import { reread } from '../../../data/queryClient';
import { PLUGIN_TABLE_KEY } from '../../../shell/pluginTable';
import type { VisualStateKey } from '../../../domain/states';
import { sizeText } from '../../../domain/components';
import type { WireRecognizerModel, WireVoiceBaseModel, WireVoiceModel, WireVoiceModelJob, WireVoiceModels } from '../../../domain/wire';
import i18next from '../../../i18n';
import { Btn, Fold, Menu, ReadIssue, SecHead, StatusTag } from '../../../ui';
import { failure } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { labelOf, pluginOffText } from '../registry';
import { SetRow } from '../SetRow';
import { defaultModel, jobErrorInfo, jobFailure, jobRuns, writeFailure } from './breezeLibrary';
import { Progress } from './Components';
import styles from './Services.module.css';
import { useKeptError } from '../../../data/keptError';

/** BreezeBlue's non-commercial licence the weights come under. */
const LICENCE_URL = 'https://huggingface.co/BreezeBlue/Breeze-TTS-2/blob/main/LICENSE';
const SOURCES = ['auto', 'huggingface', 'hf_mirror'] as const;

export function breezeEstimate(m: WireVoiceModels | null): number | null {
  return (m && (m.models.find((x) => x.id === m.current) ?? defaultModel(m)))?.estimate_gib ?? null;
}

const modelName = (m: WireVoiceModel): string =>
  m.precision ? i18next.t(`settingsGroups:breeze.plain.${m.precision}`, { defaultValue: m.name }) : m.name;

export const MODELS_KEY = ['voice', 'models'] as const;

const turns = new WeakMap<QueryClient, Record<string, number>>();
const bump = (qc: QueryClient, id: string): number => {
  const map = turns.get(qc) ?? {};
  turns.set(qc, map);
  return (map[id] = (map[id] ?? 0) + 1);
};
const currentTurn = (qc: QueryClient, id: string): number => turns.get(qc)?.[id] ?? 0;

/** Follows a model's download on the feed (`voice_download`, start_voice.py): `step` puts a job that goes on into what was
 *  read, or gives null; the entry is read again then, as at a job's end. */
function useDownload<T>(on: boolean, id: 'voice.breeze' | 'voice.base' | 'voice.recognizer', queryKey: readonly string[], step: (held: T, job: WireVoiceModelJob) => T | null) {
  const qc = useQueryClient();
  useEffect(() => {
    if (!on) return;
    const read = () => {
      bump(qc, id);
      void reread(qc, { queryKey });
    };
    return getBridge().feed.subscribe((e) => {
      if (e.event !== 'voice_download') return;
      const { id: of, job } = JSON.parse(e.data) as { id: string; job: WireVoiceModelJob | null };
      if (of !== id) return;
      bump(qc, id);
      const held = qc.getQueryState<T>(queryKey);
      // A read on its way may bring an older step back over this one.
      const next = job && held?.data && held.fetchStatus !== 'fetching' ? step(held.data, job) : null;
      if (next) qc.setQueryData<T>(queryKey, next);
      else void reread(qc, { queryKey });
    }, read);
  }, [qc, on, id, queryKey, step]);
  // Drops a late write reply once a newer write or feed update has landed.
  return <R,>(call: () => Promise<R>, apply: (reply: R) => T | null, after?: () => void) => {
    const turn = bump(qc, id);
    return call().then(async (reply) => {
      after?.();
      if (turn !== currentTurn(qc, id)) return;
      const next = apply(reply);
      if (next !== null) {
        await qc.cancelQueries({ queryKey });
        if (turn === currentTurn(qc, id)) qc.setQueryData<T>(queryKey, next);
      } else {
        void reread(qc, { queryKey });
      }
    });
  };
}

const withJob = (m: WireVoiceModels, job: WireVoiceModelJob) => (jobRuns(job) ? { ...m, job } : null);

export function useBreezeModels(on: boolean, feedOn = on) {
  const { t } = useTranslation('settingsGroups');
  const { model } = useSettings();
  const qc = useQueryClient();
  const run = useDownload<WireVoiceModels>(feedOn, 'voice.breeze', MODELS_KEY, withJob);
  const q = useQuery({ queryKey: MODELS_KEY, queryFn: readVoiceModels, enabled: on });
  const models = on ? (q.data ?? null) : null;
  const failed = on && q.isError;
  // 语音's card state comes from GET /plugins, which changes with the model in use and is not otherwise read again.
  const current = models?.current;
  const lastCurrent = useRef(current);
  useEffect(() => {
    if (lastCurrent.current !== undefined && lastCurrent.current !== current) void qc.invalidateQueries({ queryKey: PLUGIN_TABLE_KEY });
    lastCurrent.current = current;
  }, [current, qc]);
  const act = (call: () => Promise<unknown>, failText: string) =>
    run(call, (r) => (r && typeof r === 'object' && 'models' in r ? (r as WireVoiceModels) : null)).catch((e) =>
      model.notify({ message: t('breeze.actFailed', { what: failText, error: writeFailure(e) }), severity: 'danger' }),
    );
  return { models, q, failed, act };
}

export type BreezeModels = ReturnType<typeof useBreezeModels>;

const BASE_KEY = ['voice', 'base'] as const;
const withBaseProgress = <T extends { state: string; fraction: number | null; bytes_done: number | null; bytes_total: number | null; reason: string | null }>(
  item: T,
  { state, fraction, bytes_done, bytes_total, reason }: WireVoiceModelJob,
): T | null => (state === 'downloading' || state === 'verifying' ? { ...item, state, fraction, bytes_done, bytes_total, reason } : null);

export function useVoiceBase(on: boolean, feedOn = on) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, reload } = useSettings();
  const run = useDownload<WireVoiceBaseModel>(feedOn, 'voice.base', BASE_KEY, withBaseProgress);
  const q = useKeptError(useQuery({ queryKey: BASE_KEY, queryFn: readVoiceBase, enabled: on, gcTime: 0 }));
  const failed = (key: 'services.baseDownloadFailed' | 'services.baseCancelFailed' | 'services.baseImportFailed' | 'services.baseModel.deleteFailed') => (e: unknown) =>
    model.notify({ message: t(key, { error: failure(e).text }), severity: 'danger' });
  const act = (call: () => Promise<WireVoiceBaseModel>, key: Parameters<typeof failed>[0]) =>
    run(call, (b) => b, () => reload('diag')).catch(failed(key));
  const retry = () => void act(retryVoiceBase, 'services.baseDownloadFailed');
  const cancel = () => void act(cancelVoiceBase, 'services.baseCancelFailed');
  const importFolder = async () => {
    let folder;
    try {
      folder = await getBridge().files.pickFolder({ purpose: 'voice_base' });
    } catch (e) {
      return model.notify({ message: t('services.baseImportFailed', { error: failure(e).text }), severity: 'danger' });
    }
    if (!folder) return;
    await act(() => importVoiceBase(folder), 'services.baseImportFailed');
  };
  const remove = (x: WireVoiceBaseModel) =>
    model.ask({
      title: t('services.baseModel.deleteTitle', { version: x.version }),
      danger: true,
      alarm: x.in_use ? t('services.baseModel.deleteInUse') : undefined,
      note: t('breeze.deleteNote', { size: sizeText(x.disk_bytes || x.bytes_total) }),
      confirmLabel: t('common:actions.delete'),
      onConfirm: () => act(() => del<WireVoiceBaseModel>('/voice/base'), 'services.baseModel.deleteFailed'),
    });
  const clearLeftover = (x: WireVoiceBaseModel) =>
    model.ask({
      title: t('services.baseModel.clearLeftoverTitle'),
      danger: true,
      note: t('services.baseModel.clearLeftoverNote', { size: sizeText(x.disk_bytes) }),
      confirmLabel: t('services.baseModel.clearLeftover'),
      onConfirm: () => act(() => del<WireVoiceBaseModel>('/voice/base'), 'services.baseModel.deleteFailed'),
    });
  const replace = (x: WireVoiceBaseModel) =>
    model.ask({
      title: t('services.baseModel.replaceTitle', { version: x.version }),
      danger: true,
      alarm: x.in_use ? t('services.baseModel.replaceInUse') : undefined,
      note: t('services.baseModel.replaceNote'),
      confirmLabel: t('services.baseModel.replace'),
      onConfirm: importFolder,
    });
  return { base: q.data ?? null, q, failed: q.isError, retry, cancel, importFolder, remove, clearLeftover, replace };
}

export type VoiceBase = ReturnType<typeof useVoiceBase>;

const RECOGNIZER_KEY = ['voice', 'recognizer'] as const;

export function useRecognizerModel(on: boolean, feedOn = on) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model } = useSettings();
  const run = useDownload<WireRecognizerModel>(feedOn, 'voice.recognizer', RECOGNIZER_KEY, withBaseProgress);
  const q = useKeptError(useQuery({ queryKey: RECOGNIZER_KEY, queryFn: readRecognizerModel, enabled: on, gcTime: 0 }));
  const failed = (key: 'services.recognizerModel.downloadFailed' | 'services.recognizerModel.cancelFailed' | 'services.recognizerModel.deleteFailed') => (e: unknown) =>
    model.notify({ message: t(key, { error: failure(e).text }), severity: 'danger' });
  const act = (call: () => Promise<WireRecognizerModel>, key: Parameters<typeof failed>[0]) =>
    run(call, (r) => r).catch(failed(key));
  const retry = () => void act(downloadRecognizerModel, 'services.recognizerModel.downloadFailed');
  const cancel = () => void act(cancelRecognizerModel, 'services.recognizerModel.cancelFailed');
  const remove = (x: WireRecognizerModel) =>
    model.ask({
      title: t('services.recognizerModel.deleteTitle', { version: x.version }),
      danger: true,
      note: t('services.recognizerModel.deleteNote', { size: sizeText(x.disk_bytes || x.bytes_total) }),
      confirmLabel: t('common:actions.delete'),
      onConfirm: () => act(deleteRecognizerModel, 'services.recognizerModel.deleteFailed'),
    });
  return { model: q.data ?? null, q, failed: q.isError, retry, cancel, remove };
}

export type RecognizerModel = ReturnType<typeof useRecognizerModel>;

function BaseRows({ v, base: x, estimate, disabled, voiceOn }: { v: VoiceBase; base: WireVoiceBaseModel; estimate: string | null; disabled: boolean; voiceOn: boolean }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const off = t('shared.cantOperate');
  const voiceOff = !voiceOn ? pluginOffText('voice') : off;
  const meta = [x.version, sizeText(x.bytes_total), estimate].filter(Boolean).join(t('breeze.sep'));
  const [tone, label]: [VisualStateKey, string] = x.state === 'verifying' ? ['waiting', t('services.baseModel.verifying')]
    : x.state === 'ready' ? ['ok', x.in_use ? t('breeze.inUse') : t('breeze.installed')]
    : x.state === 'absent' ? ['stopped', t('breeze.notInstalled')]
    : ['broken', t('services.baseModel.failed')];
  const missing = x.reason?.match(/^import_missing:(\d+)$/)?.[1];
  const problem = missing ? t('services.baseMissing', { count: Number(missing) }) : undefined;
  return (
    <>
      <SecHead title={t('services.baseModel.group')} />
      <SetRow
        id="voiceBaseModel"
        title={t('services.baseModel.current')}
        subtitle={
          <span className={styles.meta} title={meta}>
            {meta}
          </span>
        }
        state={x.state === 'downloading' ? null : <StatusTag state={tone} label={label} />}
        desc={x.state === 'failed' ? (problem ?? jobFailure(x.reason)) : undefined}
        descTone="bad"
        info={jobErrorInfo(x.reason)}
        indent
        control={
          x.state === 'verifying' ? null : x.state === 'downloading' ? (
            <>
              <Progress pct={Math.round((x.fraction ?? 0) * 100)} label={t('services.baseProgress')} done={x.bytes_done} />
              <Btn size="sm" variant="secondary" disabled={disabled} disabledReason={off} onClick={v.cancel}>
                {t('common:actions.cancel')}
              </Btn>
            </>
          ) : x.state === 'ready' ? (
            <>
              <Btn size="sm" disabled={disabled} disabledReason={off} onClick={() => v.remove(x)}>
                {t('common:actions.delete')}
              </Btn>
              <Menu
                label={t('services.baseModel.more')}
                icon="more"
                align="right"
                items={[{ kind: 'item', label: t('services.baseModel.replace'), disabled: disabled || !voiceOn, reason: voiceOff, onSelect: () => v.replace(x) }]}
              />
            </>
          ) : (
            <>
              <Btn size="sm" disabled={disabled || !voiceOn} disabledReason={voiceOff} onClick={v.retry}>
                {t('services.download')}
              </Btn>
              <Btn size="sm" variant="secondary" disabled={disabled || !voiceOn} disabledReason={voiceOff} onClick={() => void v.importFolder()}>
                {t('services.importFolder')}
              </Btn>
              {x.disk_bytes > 0 && (
                <Btn size="sm" disabled={disabled} disabledReason={off} onClick={() => v.clearLeftover(x)}>
                  {t('services.baseModel.clearLeftover')}
                </Btn>
              )}
            </>
          )
        }
      >
        {x.state === 'ready' && x.reason && (
          <p role="status" className={styles.stateNote}>{t('services.baseModel.replaceFailed', { reason: problem ?? jobFailure(x.reason) })}</p>
        )}
      </SetRow>
    </>
  );
}

function RecognizerRows({ r, model: x, disabled }: { r: RecognizerModel; model: WireRecognizerModel; disabled: boolean }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const off = t('shared.cantOperate');
  if (!x.used && x.disk_bytes === 0) return null;
  const meta = [x.version, sizeText(x.disk_bytes || x.bytes_total)].join(t('breeze.sep'));
  const [tone, label]: [VisualStateKey, string] = x.state === 'verifying' ? ['waiting', t('services.baseModel.verifying')]
    : x.state === 'ready' ? ['ok', t('breeze.installed')]
    : x.state === 'absent' ? ['stopped', t('breeze.notInstalled')]
    : ['broken', t('services.baseModel.failed')];
  return (
    <>
      <SecHead title={t('services.recognizerModel.group')} />
      <SetRow
        id="recognizerModel"
        title={t('services.recognizerModel.current')}
        subtitle={
          <span className={styles.meta} title={meta}>
            {meta}
          </span>
        }
        state={x.state === 'downloading' ? null : <StatusTag state={tone} label={label} />}
        desc={x.state === 'failed' ? jobFailure(x.reason) : undefined}
        descTone="bad"
        info={jobErrorInfo(x.reason)}
        indent
        control={
          x.state === 'verifying' ? null : x.state === 'downloading' ? (
            <>
              <Progress pct={Math.round((x.fraction ?? 0) * 100)} label={t('services.recognizerModel.progress')} done={x.bytes_done} />
              <Btn size="sm" variant="secondary" disabled={disabled} disabledReason={off} onClick={r.cancel}>
                {t('common:actions.cancel')}
              </Btn>
            </>
          ) : x.state === 'ready' ? (
            <Btn size="sm" disabled={disabled} disabledReason={off} onClick={() => r.remove(x)}>
              {t('common:actions.delete')}
            </Btn>
          ) : (
            <>
              {x.used && (
                <Btn size="sm" disabled={disabled} disabledReason={off} onClick={r.retry}>
                  {t('services.download')}
                </Btn>
              )}
              {x.disk_bytes > 0 && (
                <Btn size="sm" disabled={disabled} disabledReason={off} onClick={() => r.remove(x)}>
                  {t('common:actions.delete')}
                </Btn>
              )}
            </>
          )
        }
      />
    </>
  );
}

/** `voiceOn`: whether the voice feature is enabled (download/activate controls stay disabled while off, deleting stays available); `local`: the engine runs in the app; `sounds`: 句中声音 shows. */
export function BreezeRows({ b, v, r, breeze, local, sounds, voiceOn, gsvEstimate, disabled }: { b: BreezeModels; v: VoiceBase; r?: RecognizerModel; breeze: boolean; local: boolean; sounds: boolean; voiceOn: boolean; gsvEstimate: string | null; disabled: boolean }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, sel } = useSettings();
  const c = useControls();
  const m = b.models;
  const current = m?.models.find((x) => x.id === m.current) ?? null;
  const fallback = m ? defaultModel(m) : undefined;
  const job = m?.job ?? null;
  const runs = jobRuns(job);
  const off = t('shared.cantOperate');
  const voiceOff = !voiceOn ? pluginOffText('voice') : off;

  const download = (x: WireVoiceModel) => void b.act(() => downloadVoiceModel(x.id), t('breeze.download'));
  const cancel = () => void b.act(cancelVoiceModel, t('common:actions.cancel'));
  const activate = (x: WireVoiceModel) => void b.act(() => activateVoiceModel(x.id), t('breeze.activate'));
  const remove = (x: WireVoiceModel) =>
    model.ask({
      title: t('breeze.deleteTitle', { name: modelName(x) }),
      danger: true,
      alarm: x.current ? t('breeze.deleteCurrent') : undefined,
      // An imported model has no catalog entry to download it from again.
      note: t(x.precision ? 'breeze.deleteNote' : 'breeze.deleteNoteImported', { size: sizeText(x.bytes) }),
      confirmLabel: t('common:actions.delete'),
      onConfirm: () => b.act(() => del<WireVoiceModels>(`/voice/models/${seg(x.id)}`), t('common:actions.delete')),
    });
  const clearPartial = (x: WireVoiceModel) =>
    model.ask({
      title: t('breeze.clearPartialTitle', { name: modelName(x) }),
      danger: true,
      note: t('breeze.clearPartialNote', { size: sizeText(x.partial_bytes) }),
      confirmLabel: t('breeze.clearPartial'),
      onConfirm: () => b.act(() => del<WireVoiceModels>(`/voice/models/${seg(x.id)}`), t('breeze.clearPartial')),
    });
  const importFile = async () => {
    let file;
    try {
      file = await getBridge().files.pickFile({ purpose: 'voice_model' });
    } catch (e) {
      return model.notify({ message: t('breeze.actFailed', { what: t('breeze.import'), error: failure(e).text }), severity: 'danger' });
    }
    if (file) await b.act(() => post<{ job: WireVoiceModelJob }>('/voice/models/import', { path: file }), t('breeze.import'));
  };

  const jobName = (j: WireVoiceModelJob) => {
    const x = m?.models.find((y) => y.id === j.id);
    return x ? modelName(x) : t('breeze.job.imported');
  };
  const jobText = (j: WireVoiceModelJob) =>
    j.state === 'importing' ? t('breeze.job.importing')
      : j.state === 'verifying' ? t('breeze.job.verifying')
      : j.source ? t('breeze.job.downloading', { source: t(`breeze.source.${j.source}`) })
      : t('breeze.job.connecting');
  const retryable = job ? m?.models.find((x) => x.id === job.id && x.precision !== null) : undefined;

  const offer = voiceOn && breeze && m && !current && !job && fallback && (
    fallback.installed ? (
      <Btn disabled={disabled} disabledReason={off} onClick={() => activate(fallback)}>
        {t('breeze.activate')}
      </Btn>
    ) : (
      <Btn disabled={disabled} disabledReason={off} onClick={() => download(fallback)}>
        {t('breeze.downloadSize', { size: sizeText(fallback.bytes) })}
      </Btn>
    )
  );
  const unread = (id: string, title: string) => <SetRow id={id} title={title} desc={t('shared.unread')} indent control={null} />;

  return (
    <div className={styles.library}>
      <ReadIssue q={b.q} what={t('breeze.model')} />
      <ReadIssue q={v.q} what={t('services.baseModel.groupBreeze')} />
      {/* Each part draws from its own read once both have answered. */}
      {(m || b.failed) && (v.base || v.failed) ? (
        <Fold
          label={t('breeze.model')}
          info={t('breeze.estimateInfo')}
          summary={!breeze ? undefined : current ? [modelName(current), current.precision ? current.name : t('breeze.imported'), memoryGibText(current.estimate_gib)].join(t('breeze.sep')) : m ? t('breeze.noModel') : t('shared.unread')}
          right={offer || undefined}
          autoOpen={sel === 'voiceModelSource'}
        >
          <div className={styles.models} role="region" aria-label={t('breeze.model')}>
            <SecHead title={t('services.baseModel.groupBreeze')} />
            {!m && unread('voiceModelUnread', t('breeze.model'))}
            {m?.models.map((x) => {
              const meta = [x.precision ? x.name : t('breeze.imported'), sizeText(x.bytes), memoryGibText(x.estimate_gib)].join(t('breeze.sep'));
              return (
                <SetRow
                  key={x.id}
                  id={`voiceModel_${x.id}`}
                  title={modelName(x)}
                  subtitle={
                    <span className={styles.meta} title={meta}>
                      {meta}
                    </span>
                  }
                  state={<StatusTag state={x.current ? 'ok' : x.installed ? 'idle' : 'stopped'} label={x.current ? t('breeze.inUse') : x.installed ? t('breeze.installed') : t('breeze.notInstalled')} />}
                  indent
                  control={
                    <>
                      {!x.installed && (
                        <Btn size="sm" disabled={disabled || !voiceOn || runs} disabledReason={runs ? t('breeze.busy') : voiceOff} onClick={() => download(x)}>
                          {t('breeze.download')}
                        </Btn>
                      )}
                      {!x.installed && x.partial_bytes > 0 && !runs && (
                        <Btn size="sm" disabled={disabled} disabledReason={off} onClick={() => clearPartial(x)}>
                          {t('breeze.clearPartial')}
                        </Btn>
                      )}
                      {x.installed && x.update_available && (
                        <Btn size="sm" disabled={disabled || !voiceOn || runs} disabledReason={runs ? t('breeze.busy') : voiceOff} onClick={() => download(x)}>
                          {t('breeze.update')}
                        </Btn>
                      )}
                      {x.installed && !x.current && (
                        <Btn size="sm" disabled={disabled || !voiceOn} disabledReason={voiceOff} onClick={() => activate(x)}>
                          {t('breeze.activate')}
                        </Btn>
                      )}
                      {x.installed && (
                        <Btn size="sm" disabled={disabled} disabledReason={off} onClick={() => remove(x)}>
                          {t('common:actions.delete')}
                        </Btn>
                      )}
                    </>
                  }
                />
              );
            })}
            <SetRow
              id="voiceModelImport"
              title={t('breeze.import')}
              desc={t('breeze.importDesc')}
              info={t('breeze.importInfo')}
              indent
              control={
                <Btn disabled={disabled || !voiceOn || runs} disabledReason={runs ? t('breeze.busy') : voiceOff} onClick={() => void importFile()}>
                  {t('breeze.pickFile')}
                </Btn>
              }
            />
            <p className={styles.licence}>
              {t('breeze.licence')}{' '}
              <a href={LICENCE_URL} target="_blank" rel="noreferrer">
                {t('breeze.licenceLink')}
              </a>
            </p>
            {v.base ? (
              <BaseRows v={v} base={v.base} estimate={gsvEstimate} disabled={disabled} voiceOn={voiceOn} />
            ) : (
              <>
                <SecHead title={t('services.baseModel.group')} />
                {unread('voiceBaseModel', t('services.baseModel.current'))}
              </>
            )}
            {r?.model && <RecognizerRows r={r} model={r.model} disabled={disabled} />}
            <SetRow
              id="voiceModelSource"
              title={labelOf('voiceModelSource')}
              desc={t('breeze.sourceDesc')}
              info={t('breeze.sourceInfo')}
              indent
              control={c.choice('voiceModelSource', SOURCES.map((value) => ({ value, label: t(`breeze.source.${value}`) })))}
            />
          </div>
        </Fold>
      ) : (
        <SetRow id="voiceModel" title={t('breeze.model')} desc={voiceOn ? t('shared.unread') : pluginOffText('voice')} control={offer || undefined} />
      )}
      {job && (
        <SetRow
          id="voiceModelJob"
          title={jobName(job)}
          desc={job.state === 'failed' ? jobFailure(job.reason) : jobText(job)}
          descTone={job.state === 'failed' ? 'bad' : 'attention'}
          info={jobErrorInfo(job.reason)}
          indent
          control={
            job.state === 'verifying' ? null : runs ? (
              <>
                <Progress pct={Math.round(job.fraction * 100)} label={t('breeze.progress', { name: jobName(job) })} done={job.bytes_done} />
                <Btn variant="secondary" disabled={disabled} disabledReason={off} onClick={cancel}>
                  {t('common:actions.cancel')}
                </Btn>
              </>
            ) : retryable ? (
              <Btn disabled={disabled} disabledReason={off} onClick={() => download(retryable)}>
                {t('common:actions.retry')}
              </Btn>
            ) : null
          }
        />
      )}
      {local && <SetRow id="voiceUnload" title={labelOf('voiceUnload')} desc={t('breeze.unloadDesc')} info={t('breeze.unloadInfo')} control={c.choice('voiceUnload')} />}
      {breeze && local && hasCardMemory() && <SetRow id="voiceSaveMemory" title={labelOf('voiceSaveMemory')} desc={t('breeze.saveMemoryDesc')} info={t('breeze.saveMemoryInfo')} control={c.choice('voiceSaveMemory')} />}
      {sounds && <SetRow id="voicePhrasing" title={labelOf('voicePhrasing')} desc={t('breeze.phrasingDesc')} info={t('breeze.phrasingInfo')} control={c.choice('voicePhrasing')} />}
      {sounds && <SetRow id="voiceInlineSounds" title={labelOf('voiceInlineSounds')} desc={t('breeze.soundsDesc')} info={t('breeze.soundsInfo')} control={c.toggle('voiceInlineSounds')} />}
    </div>
  );
}
