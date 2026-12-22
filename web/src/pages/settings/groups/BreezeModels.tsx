import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import {
  activateVoiceModel, cancelVoiceBase, cancelVoiceModel, del, downloadVoiceModel, importVoiceBase, post, readVoiceBase, readVoiceModels, retryVoiceBase, seg,
} from '../../../bridge/agentd';
import { memoryGibText } from '../../../bridge/platformText';
import { PLUGIN_TABLE_KEY } from '../../../shell/pluginTable';
import type { VisualStateKey } from '../../../domain/states';
import { downloadSize } from '../../../domain/voiceState';
import type { WireVoiceBase, WireVoiceBaseModel, WireVoiceModel, WireVoiceModelJob, WireVoiceModels } from '../../../domain/wire';
import i18next, { intlLocale } from '../../../i18n';
import { Btn, Fold, Menu, SecHead, StatusTag } from '../../../ui';
import { failure } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { labelOf, pluginOffText } from '../registry';
import { SetRow } from '../SetRow';
import { defaultModel, jobFailure, jobRuns, writeFailure } from './breezeLibrary';
import { Progress } from './Components';
import styles from './Services.module.css';

const POLL_MS = 1000;
/** BreezeBlue's non-commercial licence the weights come under. */
const LICENCE_URL = 'https://huggingface.co/BreezeBlue/Breeze-TTS-2/blob/main/LICENSE';
const SOURCES = ['auto', 'huggingface', 'hf_mirror'] as const;

/** What Breeze takes: the current model's estimate, else the default model's; null before the library is read. */
export function breezeEstimate(m: WireVoiceModels | null): number | null {
  const model = m && (m.models.find((x) => x.id === m.current) ?? defaultModel(m));
  return model ? model.estimate_gib : null;
}

/** A model's plain name: the catalog's by its precision, an imported file's own. */
const modelName = (m: WireVoiceModel): string =>
  m.precision ? i18next.t(`settingsGroups:breeze.plain.${m.precision}`, { defaultValue: m.name }) : m.name;

export const MODELS_KEY = ['voice', 'models'] as const;

/** GET /voice/models, one cache entry for the voice card and 说话's row: read while on, and every second while the last answer had
 *  a download or import running. A failed read keeps the last answer and sets failed. */
export function useBreezeModels(on: boolean) {
  const { t } = useTranslation('settingsGroups');
  const { model } = useSettings();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: MODELS_KEY,
    queryFn: readVoiceModels,
    enabled: on,
    refetchInterval: (query) => (jobRuns(query.state.data?.job ?? null) ? POLL_MS : false),
  });
  const models = on ? (q.data ?? null) : null;
  const failed = on && q.isError;
  const notify = useRef(model.notify);
  notify.current = model.notify;
  const read = useCallback(() => void qc.invalidateQueries({ queryKey: MODELS_KEY }), [qc]);
  // 语音's card state comes from GET /plugins, which changes with the model in use and is not otherwise read again.
  const current = models?.current;
  const lastCurrent = useRef(current);
  useEffect(() => {
    if (lastCurrent.current !== undefined && lastCurrent.current !== current) void qc.invalidateQueries({ queryKey: PLUGIN_TABLE_KEY });
    lastCurrent.current = current;
  }, [current, qc]);
  /** Runs a write and takes the library it answers, or reads it again after one that answers with something else. */
  const act = (call: () => Promise<unknown>, failText: string) =>
    call().then(
      (r) => (r && typeof r === 'object' && 'models' in r ? void qc.setQueryData(MODELS_KEY, r as WireVoiceModels) : read()),
      (e) => notify.current({ message: t('breeze.actFailed', { what: failText, error: writeFailure(e) }), severity: 'danger', persistent: true }),
    );
  return { models, failed, read, act };
}

export type BreezeModels = ReturnType<typeof useBreezeModels>;

const BASE_RUNS: ReadonlySet<WireVoiceBase['state']> = new Set(['downloading', 'verifying']);

/** GET /voice/base, read on mount and every second while its download or copy runs, until none does or the card closes; nothing while
 *  on is false. Each write takes the base model it answers and reads 诊断 again, whose voice state follows the base under GPT-SoVITS built in. */
export function useVoiceBase(on: boolean) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, reload } = useSettings();
  const [base, setBase] = useState<WireVoiceBaseModel | null>(null);
  // A failed read keeps the last answer, so a running download keeps its row and its poll.
  const [readFailed, setReadFailed] = useState(false);
  const read = useCallback(
    () =>
      readVoiceBase().then(
        (b) => {
          setBase(b);
          setReadFailed(false);
        },
        () => setReadFailed(true),
      ),
    [],
  );
  useEffect(() => {
    if (on) void read();
  }, [on, read]);
  const running = base !== null && BASE_RUNS.has(base.state);
  useEffect(() => {
    if (!on || !running) return;
    const timer = setInterval(() => void read(), POLL_MS);
    return () => clearInterval(timer);
  }, [on, running, read]);
  const took = (b: WireVoiceBaseModel) => {
    setBase(b);
    setReadFailed(false);
    reload('diag');
  };
  const failed = (key: 'services.baseDownloadFailed' | 'services.baseCancelFailed' | 'services.baseImportFailed' | 'services.baseModel.deleteFailed') => (e: unknown) =>
    model.notify({ message: t(key, { error: failure(e).text }), severity: 'danger', persistent: true });
  const retry = () => void retryVoiceBase().then(took, failed('services.baseDownloadFailed'));
  const cancel = () => void cancelVoiceBase().then(took, failed('services.baseCancelFailed'));
  const importFolder = async () => {
    let folder;
    try {
      folder = await getBridge().files.pickFolder({ purpose: 'voice_base' });
    } catch (e) {
      return model.notify({ message: t('services.baseImportFailed', { error: failure(e).text }), severity: 'warning' });
    }
    if (!folder) return;
    await importVoiceBase(folder).then(took, failed('services.baseImportFailed'));
  };
  const remove = (x: WireVoiceBaseModel) =>
    model.ask({
      title: t('services.baseModel.deleteTitle', { version: x.version }),
      danger: true,
      warning: x.in_use ? t('services.baseModel.deleteInUse') : undefined,
      note: t('breeze.deleteNote', { size: downloadSize(x.bytes_total) }),
      confirmLabel: t('common:actions.delete'),
      onConfirm: () => del<WireVoiceBaseModel>('/voice/base').then(took, failed('services.baseModel.deleteFailed')),
    });
  /** Delete, then import from the folder picked after it: an import copies only what is missing, so the old files go first. */
  const replace = (x: WireVoiceBaseModel) =>
    model.ask({
      title: t('services.baseModel.replaceTitle', { version: x.version }),
      danger: true,
      warning: x.in_use ? t('services.baseModel.deleteInUse') : undefined,
      note: t('services.baseModel.replaceNote'),
      confirmLabel: t('services.baseModel.replace'),
      onConfirm: () =>
        del<WireVoiceBaseModel>('/voice/base').then((after) => {
          took(after);
          return importFolder();
        }, failed('services.baseModel.deleteFailed')),
    });
  const removeOld = (o: WireVoiceBaseModel['old'][number]) =>
    model.ask({
      title: t('services.baseModel.deleteOldTitle', { version: oldTitle(o) }),
      danger: true,
      note: t('services.baseModel.deleteOldNote', { size: downloadSize(o.bytes) }),
      confirmLabel: t('common:actions.delete'),
      onConfirm: () => del<WireVoiceBaseModel>(`/voice/base/old/${seg(o.version)}`).then(took, failed('services.baseModel.deleteFailed')),
    });
  return { base, failed: readFailed, read, retry, cancel, importFolder, remove, replace, removeOld };
}

export type VoiceBase = ReturnType<typeof useVoiceBase>;

/** An old base version in plain words: its family from the id (gsv-v5-0c1d2e3 → v5) and the day its directory was last written. */
const oldTitle = (o: WireVoiceBaseModel['old'][number]): string =>
  i18next.t('settingsGroups:services.baseModel.oldTitle', {
    family: o.version.match(/v\d+/)?.[0] ?? o.version,
    date: new Intl.DateTimeFormat(intlLocale(), { month: 'short', day: 'numeric' }).format(o.modified * 1000),
  });

/** 管理模型's GPT-SoVITS base model: the current version with its state and what can be done to it, then the versions an earlier app
 *  left, folded. estimate: its memory while it speaks, where one is known. */
function BaseRows({ v, base: x, estimate, disabled }: { v: VoiceBase; base: WireVoiceBaseModel; estimate: string | null; disabled: boolean }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const off = t('shared.cantOperate');
  const meta = [x.version, x.variant && t(`services.variant.${x.variant}`), downloadSize(x.bytes_total), estimate].filter(Boolean).join(t('breeze.sep'));
  const [tone, label]: [VisualStateKey, string] = x.state === 'ready' ? ['ok', t('breeze.installed')]
    : x.state === 'absent' ? ['stopped', t('breeze.notInstalled')]
    : ['broken', t('services.baseModel.failed')];
  const missing = x.reason?.match(/^import_missing:(\d+)$/)?.[1];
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
        state={
          x.state === 'verifying' ? (
            <StatusTag state="waiting" label={t('services.baseModel.verifying')} />
          ) : x.state === 'downloading' ? null : x.in_use && x.state === 'ready' ? (
            <StatusTag state="ok" label={t('breeze.inUse')} />
          ) : (
            <StatusTag state={tone} label={label} />
          )
        }
        desc={x.state === 'failed' ? (missing ? t('services.baseMissing', { count: Number(missing) }) : t('services.baseFailed')) : undefined}
        descTone="bad"
        indent
        control={
          x.state === 'downloading' || x.state === 'verifying' ? (
            x.state === 'downloading' && (
              <>
                <Progress pct={Math.round((x.fraction ?? 0) * 100)} label={t('services.baseProgress')} />
                <Btn size="sm" variant="secondary" disabled={disabled} disabledReason={off} onClick={v.cancel}>
                  {t('common:actions.cancel')}
                </Btn>
              </>
            )
          ) : x.state === 'ready' ? (
            <>
              <Btn size="sm" disabled={disabled} disabledReason={off} onClick={() => v.remove(x)}>
                {t('common:actions.delete')}
              </Btn>
              <Menu
                label={t('services.baseModel.more')}
                icon="more"
                align="right"
                items={[{ kind: 'item', label: t('services.baseModel.replace'), disabled, reason: off, onSelect: () => v.replace(x) }]}
              />
            </>
          ) : (
            <>
              <Btn size="sm" disabled={disabled} disabledReason={off} onClick={v.retry}>
                {t('services.download')}
              </Btn>
              <Btn size="sm" variant="secondary" disabled={disabled} disabledReason={off} onClick={() => void v.importFolder()}>
                {t('services.importFolder')}
              </Btn>
            </>
          )
        }
      />
      {x.old.length > 0 && (
        <Fold label={t('services.baseModel.old')} count={x.old.length}>
          {x.old.map((o) => (
            // SetRow's title is text only, so the full id rides on a wrapper.
            <div key={o.version} title={o.version}>
              <SetRow
                id={`voiceBaseOld_${o.version}`}
                title={oldTitle(o)}
                indent
                control={
                  <>
                    <span className={styles.meta}>{downloadSize(o.bytes)}</span>
                    <Btn size="sm" disabled={disabled} disabledReason={off} onClick={() => v.removeOld(o)}>
                      {t('common:actions.delete')}
                    </Btn>
                  </>
                }
              />
            </div>
          ))}
        </Fold>
      )}
    </>
  );
}

/** On the voice card under every engine: the 语音模型 fold (closed, Breeze's current model or 还没有语音模型 under built-in Breeze; open,
 *  the Breeze models with their import and licence, the GPT-SoVITS base model, and the download source both use), Breeze's one job row,
 *  then 句中声音 under Breeze built in or on a Breeze 服务 (`sounds`). voiceOn: the voice feature runs; while it is off nothing is read and
 *  there is no fold, only a row saying so. */
export function BreezeRows({ b, v, breeze, sounds, voiceOn, gsvEstimate, disabled }: { b: BreezeModels; v: VoiceBase; breeze: boolean; sounds: boolean; voiceOn: boolean; gsvEstimate: string | null; disabled: boolean }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, sel } = useSettings();
  const c = useControls();
  const m = b.models;
  const current = m?.models.find((x) => x.id === m.current) ?? null;
  const fallback = m ? defaultModel(m) : undefined;
  const job = m?.job ?? null;
  const runs = jobRuns(job);
  const off = t('shared.cantOperate');

  const download = (x: WireVoiceModel) => void b.act(() => downloadVoiceModel(x.id), t('breeze.download'));
  const cancel = () => void b.act(cancelVoiceModel, t('common:actions.cancel'));
  const activate = (x: WireVoiceModel) => void b.act(() => activateVoiceModel(x.id), t('breeze.activate'));
  const remove = (x: WireVoiceModel) =>
    model.ask({
      title: t('breeze.deleteTitle', { name: modelName(x) }),
      danger: true,
      warning: x.current ? t('breeze.deleteCurrent') : undefined,
      // An imported model has no catalog entry to download it from again.
      note: t(x.precision ? 'breeze.deleteNote' : 'breeze.deleteNoteImported', { size: downloadSize(x.bytes) }),
      confirmLabel: t('common:actions.delete'),
      onConfirm: () => b.act(() => del<WireVoiceModels>(`/voice/models/${seg(x.id)}`), t('common:actions.delete')),
    });
  const importFile = async () => {
    let file;
    try {
      file = await getBridge().files.pickFile({ purpose: 'voice_model' });
    } catch (e) {
      return model.notify({ message: t('breeze.actFailed', { what: t('breeze.import'), error: failure(e).text }), severity: 'warning' });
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
  const failedType = job?.reason?.startsWith('error:') ? job.reason.slice(6) : null;
  const retryable = job ? m?.models.find((x) => x.id === job.id && x.precision !== null) : undefined;

  const offer = breeze && m && !current && !job && fallback && (
    fallback.installed ? (
      <Btn disabled={disabled} disabledReason={off} onClick={() => activate(fallback)}>
        {t('breeze.activate')}
      </Btn>
    ) : (
      <Btn disabled={disabled} disabledReason={off} onClick={() => download(fallback)}>
        {t('breeze.downloadSize', { size: downloadSize(fallback.bytes) })}
      </Btn>
    )
  );
  const unread = (id: string, title: string, retry: () => void) => (
    <SetRow
      id={id}
      title={title}
      desc={t('shared.unread')}
      indent
      control={
        <Btn size="sm" onClick={retry}>
          {t('common:actions.retry')}
        </Btn>
      }
    />
  );

  return (
    <div className={styles.library} data-breeze-models="">
      {/* Each part draws from its own read once both have answered. */}
      {voiceOn && (m || b.failed) && (v.base || v.failed) ? (
        <Fold
          label={t('breeze.model')}
          info={t('breeze.estimateInfo')}
          summary={!breeze ? undefined : current ? [modelName(current), current.precision ? current.name : t('breeze.imported'), memoryGibText(current.estimate_gib)].join(t('breeze.sep')) : m ? t('breeze.noModel') : t('shared.unread')}
          right={offer || undefined}
          autoOpen={sel === 'voiceModelSource'}
        >
          <div className={styles.models} role="region" aria-label={t('breeze.model')}>
            <SecHead title={t('services.baseModel.groupBreeze')} />
            {!m && unread('voiceModelUnread', t('breeze.model'), b.read)}
            {m?.models.map((x) => {
              const meta = [x.precision ? x.name : t('breeze.imported'), downloadSize(x.bytes), memoryGibText(x.estimate_gib)].join(t('breeze.sep'));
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
                        <Btn size="sm" disabled={disabled || runs} disabledReason={runs ? t('breeze.busy') : off} onClick={() => download(x)}>
                          {t('breeze.download')}
                        </Btn>
                      )}
                      {x.installed && !x.current && (
                        <Btn size="sm" disabled={disabled} disabledReason={off} onClick={() => activate(x)}>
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
                <Btn disabled={disabled || runs} disabledReason={runs ? t('breeze.busy') : off} onClick={() => void importFile()}>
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
              <BaseRows v={v} base={v.base} estimate={gsvEstimate} disabled={disabled} />
            ) : (
              <>
                <SecHead title={t('services.baseModel.group')} />
                {unread('voiceBaseModel', t('services.baseModel.current'), () => void v.read())}
              </>
            )}
            <SetRow
              id="voiceModelSource"
              title={labelOf('voiceModelSource')}
              desc={t('breeze.sourceDesc')}
              info={t('breeze.sourceInfo')}
              indent
              control={c.select('voiceModelSource', SOURCES.map((value) => ({ value, label: t(`breeze.source.${value}`) })))}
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
          info={failedType ? t('breeze.failed.errorInfo', { type: failedType }) : undefined}
          indent
          control={
            runs ? (
              <>
                {job.state !== 'verifying' && <Progress pct={Math.round(job.fraction * 100)} label={t('breeze.progress', { name: jobName(job) })} />}
                {job.state !== 'verifying' && (
                  <Btn variant="secondary" disabled={disabled} disabledReason={off} onClick={cancel}>
                    {t('common:actions.cancel')}
                  </Btn>
                )}
              </>
            ) : retryable ? (
              <Btn disabled={disabled} disabledReason={off} onClick={() => download(retryable)}>
                {t('common:actions.retry')}
              </Btn>
            ) : null
          }
        />
      )}
      {sounds && <SetRow id="voiceInlineSounds" title={labelOf('voiceInlineSounds')} desc={t('breeze.soundsDesc')} info={t('breeze.soundsInfo')} control={c.toggle('voiceInlineSounds')} />}
    </div>
  );
}
