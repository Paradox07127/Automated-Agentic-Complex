// 新建 requests: a role task is a background job, a coding task an own session.
import { getBridge } from '../../bridge';
import { post } from '../../bridge/agentd';
import type { PickedHandle } from '../../bridge/protocol';
import { ellipsize } from '../../domain';
import i18next from '../../i18n';
import { isPluginOff } from '../../shell/plugins';
import type { PushToast } from '../../shell/toast';
import { failMessage } from './actions';
import type { CreateDraft, DispatchKind } from './CreateForm';

/** workspace.py _relative: a relative POSIX path, no backslash and no empty, `.` or `..` part; the form takes four text formats. */
const artifactOk = (p: string) => !/^[/~]|\\/.test(p) && p.split('/').every((s) => s !== '' && s !== '.' && s !== '..') && /\.(md|txt|csv|json)$/i.test(p);

const sectionsOf = (s: string) => s.split(/[、,，;；\n]+/).map((x) => x.trim()).filter(Boolean);

/** Why the draft cannot be sent yet; null when it can. */
export function draftProblem(d: CreateDraft, canPick: boolean): string | null {
  if (d.kind === 'code') {
    if (!canPick) return i18next.t('tasks:create.noPicker');
    if (!d.cwd) return i18next.t('tasks:create.noDir');
    return d.brief.trim() ? null : i18next.t('tasks:create.noBrief');
  }
  if (!d.title.trim()) return i18next.t('tasks:create.noTitle');
  if (!d.brief.trim()) return i18next.t('tasks:create.noBrief');
  const artifact = d.artifact.trim();
  if (artifact && !artifactOk(artifact)) return i18next.t('tasks:create.badArtifact');
  if (!artifact && sectionsOf(d.sections).length > 0) return i18next.t('tasks:create.noArtifact');
  return null;
}

/** The refusal of a send whose plug-in agentd does not run. */
export const offText = (kind: DispatchKind) => i18next.t('tasks:create.off', { feature: i18next.t(kind === 'code' ? 'plugins:coding_sessions' : 'plugins:personal_agent') });

/** Toast text for a failed send; null when there is nothing to say. */
export function dispatchFailText(e: unknown, kind: DispatchKind): string | null {
  const reason = isPluginOff(e) ? offText(kind) : failMessage(e);
  return reason === null ? null : i18next.t('tasks:page.dispatchFailed', { reason });
}

/** The folder a coding task runs in, from the native picker; null when none was picked or the picker failed, either said in a toast. */
export async function pickFolder(push: PushToast): Promise<PickedHandle | null> {
  try {
    const h = await getBridge().files.pickFolder({ purpose: 'session_cwd' });
    if (!h) push(i18next.t('tasks:page.pickFolder.none'));
    return h;
  } catch {
    push(i18next.t('tasks:page.pickFolder.unsupported'), { severity: 'danger' });
    return null;
  }
}

/** Sends the draft; `select` is the new task row's id (a coding session's own id), `label` names it in the toast. */
export async function submitDraft(d: CreateDraft): Promise<{ select: string; label: string }> {
  if (d.kind === 'code') {
    const prompt = d.brief.trim();
    const { session_id } = await post<{ session_id: string }>('/sessions', { target: d.agent, cwd: d.cwd, prompt, mode: d.mode });
    const line = prompt.split('\n')[0] ?? '';
    return { select: session_id, label: ellipsize(line, 24) };
  }
  const title = d.title.trim();
  const artifact = d.artifact.trim();
  const sections = sectionsOf(d.sections);
  const job = await post<{ job_id: string }>('/agent/jobs', {
    title,
    text: d.brief.trim(),
    scope_id: d.scopeId,
    ...(d.goalId ? { goal_id: d.goalId } : {}),
    ...(artifact ? { expected_outputs: { artifacts: [{ path: artifact, ...(sections.length > 0 ? { checks: { required_sections: sections } } : {}) }] } } : {}),
  });
  return { select: `job:${job.job_id}`, label: title };
}
