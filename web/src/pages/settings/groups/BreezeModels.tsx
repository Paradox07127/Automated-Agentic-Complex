import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { activateVoiceModel, cancelVoiceModel, deleteVoiceModel, downloadVoiceModel, importVoiceModel, readVoiceModels } from '../../../bridge/agentd';
import { shellPlatform } from '../../../bridge/platformText';
import { downloadSize } from '../../../domain/voiceState';
import type { WireVoiceModel, WireVoiceModelJob, WireVoiceModels } from '../../../domain/wire';
import i18next from '../../../i18n';
import { Btn, StatusTag } from '../../../ui';
import { failure } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { defaultModel, jobFailure, jobRuns } from './breezeLibrary';
import { Progress } from './Components';
import styles from './Services.module.css';

const POLL_MS = 1000;
/** BreezeBlue's non-commercial licence the weights come under. */
const LICENCE_URL = 'https://huggingface.co/BreezeBlue/Breeze-TTS-2/blob/main/LICENSE';
const SOURCES = ['auto', 'huggingface', 'hf_mirror'] as const;

/** 约 X GB 显存 on Windows, 约 X GB 内存 on macOS: a component's or model's memory on this machine. */
export const memoryText = (gib: number): string =>
  i18next.t(shellPlatform() === 'windows' ? 'settingsGroups:breeze.vram' : 'settingsGroups:breeze.ram', { gb: gib.toFixed(1) });

/** What Breeze takes: the current model's estimate, else the default model's; null before the library is read. */
export function breezeEstimate(m: WireVoiceModels | null): number | null {
  const model = m && (m.models.find((x) => x.id === m.current) ?? defaultModel(m));
  return model ? model.estimate_gib : null;
}

/** A model's plain name: the catalog's by its precision, an imported file's own. */
export const modelName = (m: WireVoiceModel): string =>
  m.precision ? i18next.t(`settingsGroups:breeze.plain.${m.precision}`, { defaultValue: m.name }) : m.name;

/** GET /voice/models, read on mount and every second while a download or import runs, until none does or the card closes. */
export function useBreezeModels(on: boolean) {
  const { t } = useTranslation('settingsGroups');
  const { model } = useSettings();
  const [models, setModels] = useState<WireVoiceModels | null>(null);
  const notify = useRef(model.notify);
  notify.current = model.notify;
  const read = useCallback(() => readVoiceModels().then(setModels, () => setModels(null)), []);
  useEffect(() => {
    if (on) void read();
  }, [on, read]);
  const running = jobRuns(models?.job ?? null);
  useEffect(() => {
    if (!on || !running) return;
    const timer = setInterval(() => void read(), POLL_MS);
    return () => clearInterval(timer);
  }, [on, running, read]);
  /** Runs a write and takes the library it answers, or reads it again after one that answers with something else. */
  const act = (call: () => Promise<unknown>, failText: string) =>
    call().then(
      (r) => (r && typeof r === 'object' && 'models' in r ? setModels(r as WireVoiceModels) : void read()),
      (e) => notify.current({ message: t('breeze.actFailed', { what: failText, error: failure(e).text }), severity: 'danger', persistent: true }),
    );
  return { models, read, act };
}

export type BreezeModels = ReturnType<typeof useBreezeModels>;

/** Under Breeze on the voice card: the current model or 还没有语音模型, the one job row, 管理模型 with the library, import, the
 *  download source and the licence, then 句中声音. */
export function BreezeRows({ b, disabled }: { b: BreezeModels; disabled: boolean }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model } = useSettings();
  const c = useControls();
  const [open, setOpen] = useState(false);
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
      note: t('breeze.deleteNote', { size: downloadSize(x.bytes) }),
      confirmLabel: t('common:actions.delete'),
      onConfirm: () => b.act(() => deleteVoiceModel(x.id), t('common:actions.delete')),
    });
  const importFile = async () => {
    let file;
    try {
      file = await getBridge().files.pickFile({ purpose: 'voice_model' });
    } catch (e) {
      return model.notify({ message: t('breeze.actFailed', { what: t('breeze.import'), error: failure(e).text }), severity: 'warning' });
    }
    if (file) await b.act(() => importVoiceModel(file), t('breeze.import'));
  };

  const jobName = (j: WireVoiceModelJob) => {
    const x = m?.models.find((y) => y.id === j.id);
    return x ? modelName(x) : j.id;
  };
  const jobText = (j: WireVoiceModelJob) =>
    j.state === 'importing' ? t('breeze.job.importing')
      : j.state === 'verifying' ? t('breeze.job.verifying')
      : j.source ? t('breeze.job.downloading', { source: t(`breeze.source.${j.source}`) })
      : t('breeze.job.connecting');
  const failedType = job?.reason?.startsWith('error:') ? job.reason.slice(6) : null;
  const retryable = job ? m?.models.find((x) => x.id === job.id && x.precision !== null) : undefined;

  return (
    <div data-breeze-models="">
      <SetRow
        id="voiceModel"
        title={t('breeze.model')}
        desc={current ? [modelName(current), current.precision ? current.name : t('breeze.imported'), memoryText(current.estimate_gib)].join(t('breeze.sep'))
          : m ? t('breeze.noModel') : t('shared.unread')}
        // The model in use is a state, not a description, so it stays on screen.
        descTone={current ? 'ok' : m ? 'attention' : undefined}
        info={t('breeze.estimateInfo')}
        control={
          <>
            {m && !current && !job && fallback && (
              <Btn disabled={disabled} disabledReason={off} onClick={() => download(fallback)}>
                {t('breeze.downloadSize', { size: downloadSize(fallback.bytes) })}
              </Btn>
            )}
            <Btn variant="secondary" aria-expanded={open} disabled={!m} disabledReason={t('shared.unread')} onClick={() => setOpen(!open)}>
              {open ? t('breeze.manageClose') : t('breeze.manage')}
            </Btn>
          </>
        }
      />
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
      {open && m && (
        <div className={styles.models} role="region" aria-label={t('breeze.manage')}>
          {m.models.map((x) => (
            <SetRow
              key={x.id}
              id={`voiceModel_${x.id}`}
              title={modelName(x)}
              state={<StatusTag state={x.current ? 'ok' : x.installed ? 'idle' : 'stopped'} label={x.current ? t('breeze.current') : x.installed ? t('breeze.installed') : t('breeze.notInstalled')} />}
              indent
              control={
                <>
                  <span className={styles.meta}>{[x.precision ? x.name : t('breeze.imported'), downloadSize(x.bytes), memoryText(x.estimate_gib)].join(t('breeze.sep'))}</span>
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
                    <Btn size="sm" variant="danger" disabled={disabled} disabledReason={off} onClick={() => remove(x)}>
                      {t('common:actions.delete')}
                    </Btn>
                  )}
                </>
              }
            />
          ))}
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
          <SetRow
            id="voiceModelSource"
            title={labelOf('voiceModelSource')}
            desc={t('breeze.sourceDesc')}
            info={t('breeze.sourceInfo')}
            indent
            control={c.select('voiceModelSource', SOURCES.map((value) => ({ value, label: t(`breeze.source.${value}`) })))}
          />
          <p className={styles.licence}>
            {t('breeze.licence')}{' '}
            <a href={LICENCE_URL} target="_blank" rel="noreferrer">
              {t('breeze.licenceLink')}
            </a>
          </p>
        </div>
      )}
      <SetRow id="voiceInlineSounds" title={labelOf('voiceInlineSounds')} desc={t('breeze.soundsDesc')} info={t('breeze.soundsInfo')} control={c.toggle('voiceInlineSounds')} />
    </div>
  );
}
