// The Breeze library's state as the settings card and the guide read it, apart from the card so the guide's surface does not load 组件.
import { AgentdCallError } from '../../../bridge/agentd';
import type { WireVoiceBase, WireVoiceModel, WireVoiceModelJob, WireVoiceModels } from '../../../domain/wire';
import i18next from '../../../i18n';
import { failure } from '../api';

const RUNNING: ReadonlySet<WireVoiceModelJob['state']> = new Set(['downloading', 'importing', 'verifying']);

export const jobRuns = (job: WireVoiceModelJob | null): boolean => job != null && RUNNING.has(job.state);
export const defaultModel = (m: WireVoiceModels): WireVoiceModel | undefined => m.models.find((x) => x.default);

/** The exception's type in an `error:<type>` reason, for the ⓘ jobFailure's words point to. */
export const jobErrorInfo = (reason: string | null | undefined): string | undefined =>
  reason?.startsWith('error:') ? i18next.t('settingsGroups:breeze.failed.errorInfo', { type: reason.slice(6) }) : undefined;

export function jobFailure(reason: string | null): string {
  const key = reason === 'disk_space' || reason === 'download' || reason === 'sha256' || reason === 'unpack' || reason === 'io' ? reason : 'error';
  return i18next.t(`settingsGroups:breeze.failed.${key}`);
}

/** Why a write to the library failed; agentd answers `busy` while another download or import runs. */
export const writeFailure = (e: unknown): string =>
  e instanceof AgentdCallError && e.code === 'busy' ? i18next.t('settingsGroups:breeze.busy') : failure(e).text;

/** The Breeze library as the guide's base model: the running job, the current model ready, a failed job, else absent at the default's size. */
export function breezeBase(m: WireVoiceModels): WireVoiceBase {
  const bytes = (id: string | null) => m.models.find((x) => x.id === id)?.bytes ?? 0;
  const job = m.job;
  if (job && jobRuns(job)) {
    return { ...job, state: job.state === 'verifying' ? 'verifying' : 'downloading' };
  }
  if (m.current) return { state: 'ready', fraction: null, bytes_done: null, bytes_total: bytes(m.current), reason: null };
  if (job) return { ...job, state: 'failed' };
  return { state: 'absent', fraction: null, bytes_done: null, bytes_total: defaultModel(m)?.bytes ?? 0, reason: null };
}
