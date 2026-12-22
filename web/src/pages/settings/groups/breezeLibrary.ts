// The Breeze library's state as the settings card and the guide read it, apart from the card so the guide's surface does not load 组件.
import { AgentdCallError } from '../../../bridge/agentd';
import type { WireVoiceBase, WireVoiceModel, WireVoiceModelJob, WireVoiceModels } from '../../../domain/wire';
import i18next from '../../../i18n';
import { failure } from '../api';

const RUNNING: ReadonlySet<WireVoiceModelJob['state']> = new Set(['downloading', 'importing', 'verifying']);

export const jobRuns = (job: WireVoiceModelJob | null): boolean => job != null && RUNNING.has(job.state);
export const defaultModel = (m: WireVoiceModels): WireVoiceModel | undefined => m.models.find((x) => x.default);

/** A failed job's reason as a sentence that says what to do. */
export function jobFailure(reason: string | null): string {
  const key = reason === 'disk_space' || reason === 'download' || reason === 'sha_mismatch' ? reason : 'error';
  return i18next.t(`settingsGroups:breeze.failed.${key}`);
}

/** Why a write to the library failed; agentd answers `busy` while another download or import runs. */
export const writeFailure = (e: unknown): string =>
  e instanceof AgentdCallError && e.code === 'busy' ? i18next.t('settingsGroups:breeze.busy') : failure(e).text;

/** The Breeze library as the guide's base model: the running job, the current model ready, a failed job, else absent at the default's size. */
export function breezeBase(m: WireVoiceModels): WireVoiceBase {
  const bytes = (id: string | null) => m.models.find((x) => x.id === id)?.bytes ?? 0;
  const job = m.job;
  // A job's bytes are those on disk so far; its total is its model's size.
  const total = (j: WireVoiceModelJob) => m.models.find((x) => x.id === j.id)?.bytes ?? j.bytes;
  if (job && jobRuns(job)) {
    return { state: job.state === 'verifying' ? 'verifying' : 'downloading', fraction: job.fraction, bytes_done: job.bytes, bytes_total: total(job), reason: null };
  }
  if (m.current) return { state: 'ready', fraction: null, bytes_done: null, bytes_total: bytes(m.current), reason: null };
  if (job) return { state: 'failed', fraction: null, bytes_done: null, bytes_total: total(job), reason: job.reason };
  return { state: 'absent', fraction: null, bytes_done: null, bytes_total: defaultModel(m)?.bytes ?? 0, reason: null };
}
