// The components downloaded when a choice first needs them: asked with the size where the choice is made and saved once installed,
// or started by the shell at the app's start for a choice that is on. A download goes on, and shows again, whatever page is open.
import { useEffect, type ReactNode } from 'react';
import { getBridge } from '../../bridge';
import { AgentdCallError, get, post } from '../../bridge/agentd';
import { CARD_TABLE, offerOf, RUNNING, type StartInstalls, VOICE_ENGINE, type WireComponentEntry, type WireComponentIndex, type WireComponents } from '../../../../protocol/ui-bridge/components.mts';
import { saveRefused } from '../../bridge/settings';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';
import { Btn } from '../../ui';
import { failure } from './api';
import type { Vals } from './fields';
import { type FirstUse, JobCtl, nameOf, POLL_MS, readInUse, reasonText, setFirstUse, sizeText, takeBody, useFirstUses } from './groups/Components';
import type { ConfirmSpec } from './model';
import { SetRow } from './SetRow';
import styles from './groups/Components.module.css';

type FirstUseId = typeof VOICE_ENGINE | typeof CARD_TABLE;
const titleOf = (id: FirstUseId) => nameOf(id)!;

/** Installed ones whose choice waits for the last download, which a restart of the backend would end. */
const installed = new Map<FirstUseId, () => Promise<unknown>>();
/** The components whose place is on screen: a failure shows there, any other one in a notice. */
const shown = new Set<string>();

const unavailable = (reason: string, final = false): FirstUse => ({ job: null, note: i18next.t('settingsGroups:components.firstUse.unavailable', { reason }), final });

const notOffered = ({ url_set, state, reason }: WireComponentIndex) => unavailable(!url_set ? i18next.t('settingsGroups:components.firstUse.noIndex')
  : state === 'failed' && reason !== 'unpublished' ? reasonText('indexReason', reason ?? '').text
  : i18next.t('settingsGroups:components.firstUse.noVersion'), !url_set);
const failedInstall = (reason: string): FirstUse => ({ job: null, note: i18next.t('settingsGroups:components.installFailed', { reason }) });

function end(id: string, at: FirstUse): void {
  setFirstUse(id, at);
  if (!shown.has(id)) toast(`${nameOf(id)!} │ ${at.note}`, { severity: 'danger', persistent: true });
}
const installedNotice = (ids: string[]) =>
  toast(i18next.t('settingsGroups:components.firstUse.installed', { title: ids.map(nameOf).join(i18next.t('settings:listSep')) }), { severity: 'success' });

/** What to download of `id`, the index read again when it lists none; else why there is nothing. */
async function find(id: FirstUseId): Promise<WireComponentEntry | FirstUse> {
  try {
    let body = await get<WireComponents>('/components');
    if (!offerOf(body, id) && body.index.url_set) body = await post<WireComponents>('/components/refresh');
    return offerOf(body, id) ?? notOffered(body.index);
  } catch (e) {
    return unavailable(failure(e).text);
  }
}

/** Installs `id`, then `save`s the choice and restarts the backend, once for all that were on their way. */
async function install(id: FirstUseId, save: () => Promise<unknown>): Promise<void> {
  const failed = (reason: string) => end(id, failedInstall(reason));
  const show = (state: 'downloading' | 'installing') => ({ job: { id, version: '', op: 'install' as const, state, fraction: null, reason: null } });
  let body: WireComponents | null = null;
  for (;;) {
    const job = body?.jobs.find((j) => j.id === id);
    if (job?.state === 'failed') return failed(reasonText('jobReason', job.reason ?? '').text);
    const done = job ? job.state === 'done' : body?.store.installed.some((c) => c.id === id && !c.broken) === true;
    if (done) installed.set(id, save);
    if (done && !body!.jobs.some((j) => RUNNING.has(j.state))) break;
    const at: FirstUse = done ? show('installing') : job ? { job } : show('downloading');
    setFirstUse(id, at);
    if (job || done) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      body = await get<WireComponents>('/components').then(takeBody, () => body);
    } else {
      // Not begun, or ended by a restart of the backend.
      const found = await find(id);
      if ('job' in found) return end(id, found);
      try {
        body = takeBody(await post<WireComponents>('/components/install', { id, version: found.version }));
      } catch (e) {
        // `busy`: 组件 began it.
        if (!(e instanceof AgentdCallError && e.code === 'busy')) return failed(failure(e).text);
        body = await get<WireComponents>('/components').then(takeBody, () => null);
      }
    }
    // Canceled, or taken along by the one that was installed last.
    if (useFirstUses.getState()[id] !== at) return;
  }
  const ready = [...installed];
  installed.clear();
  for (const [x] of ready) setFirstUse(x, show('installing'));
  for (const [, saved] of ready) await saved();
  await getBridge().supervisor.restart('agentd').then(
    () => installedNotice(ready.map(([x]) => x)),
    () => toast(i18next.t('settings:model.restartFailed'), { severity: 'danger', persistent: true }),
  );
  await readInUse();
  for (const [x] of ready) setFirstUse(x, null);
}

/** Shows what the shell downloads since the app's start. */
export function followInstalls(): void {
  let last: StartInstalls = {};
  getBridge().app.onRuntime(({ installs }) => {
    const before = last;
    last = installs;
    for (const [id, at] of Object.entries(installs)) {
      if (JSON.stringify(at) === JSON.stringify(before[id])) continue;
      if (!('id' in at)) end(id, notOffered(at));
      else if (at.state === 'failed') end(id, failedInstall(reasonText('jobReason', at.reason ?? '').text));
      else setFirstUse(id, { job: at });
    }
    const gone = Object.entries(before).filter(([id, at]) => !(id in installs) && 'id' in at && at.state !== 'failed').map(([id]) => id);
    if (gone.length === 0) return;
    // Before the state clears: a page that still read them as missing would restart the backend again.
    void readInUse().then((used) => {
      const ready = gone.filter((id) => used?.some((c) => c.id === id));
      if (ready.length > 0) installedNotice(ready);
      for (const id of gone) setFirstUse(id, null);
    });
  });
}

function cancel(id: FirstUseId): void {
  const title = titleOf(id);
  void post('/components/cancel', { id }).then(
    () => {
      setFirstUse(id, null);
      toast(i18next.t('settingsGroups:components.canceled', { title }));
    },
    (e: unknown) => {
      // The install ended first, and its choice is being saved.
      if (e instanceof AgentdCallError && e.code === 'not_running') return;
      toast(i18next.t('settingsGroups:components.actFailed', { what: i18next.t('settingsGroups:components.action.cancel', { title }), error: failure(e).text }), { severity: 'danger' });
    },
  );
}

/** Does `now` when the app has `id`; else asks to download it, and `save` saves the choice once it is installed. Resolves what `now` does, false after an ask. */
export async function firstUse<T>(id: FirstUseId, ask: (spec: ConfirmSpec) => void, now: () => T | Promise<T>, save: () => Promise<unknown>, more?: ReactNode): Promise<T | false> {
  const used = await readInUse();
  if (!used || used.some((c) => c.id === id)) return now();
  const at = useFirstUses.getState()[id];
  if (at && at.note === undefined) return false;
  setFirstUse(id, { job: null });
  const found = await find(id);
  if ('job' in found) {
    setFirstUse(id, found);
    return false;
  }
  setFirstUse(id, null);
  ask({
    title: i18next.t('settingsGroups:components.firstUse.title', { title: titleOf(id) }),
    note: <>{i18next.t('settingsGroups:components.firstUse.note', { size: sizeText(found.bytes) })} {more}</>,
    confirmLabel: i18next.t('settingsGroups:components.mocap.go'),
    onConfirm: () => void install(id, save),
  });
  return false;
}

/** Saves config.json rows from any page, and says why when it could not. */
export async function saveChoice(changes: Vals, what: string): Promise<void> {
  const why = await getBridge().settings.save(changes).then((r) => r.error && saveRefused(r.error), () => i18next.t('settings:api.noNative'));
  if (why) toast(i18next.t('settings:model.notSaved', { what, reason: why }), { severity: 'danger', persistent: true });
}

/** Where a first use of `id` is: its line and its control, null with nothing to show. `missing`: the choice is on and the app has no copy. */
export function useFirstUse(id: FirstUseId | null, missing: boolean, onChoose: () => void): { text?: string; control?: ReactNode } | null {
  const at = useFirstUses((s) => (id ? s[id] : undefined));
  useEffect(() => {
    if (!id) return;
    shown.add(id);
    return () => void shown.delete(id);
  }, [id]);
  if (!id || (!at && !missing)) return null;
  if (at?.job) return { control: <JobCtl job={at.job} title={titleOf(id)} onCancel={() => cancel(id)} /> };
  if (at && at.note === undefined) return { text: i18next.t('settingsGroups:components.index.reading') };
  return {
    text: at?.note ?? i18next.t('settingsGroups:components.firstUse.needed'),
    control: at?.final ? undefined : <Btn size="sm" onClick={onChoose}>{at ? i18next.t('common:actions.retry') : i18next.t('settingsGroups:components.firstUse.download')}</Btn>,
  };
}

/** `useFirstUse` as a row under the choice; `children` beside its control. */
export function FirstUseLine({ id, missing, onChoose, children }: { id: FirstUseId; missing: boolean; onChoose: () => void; children?: ReactNode }) {
  const use = useFirstUse(id, missing, onChoose);
  if (!use) return null;
  return <SetRow id={`use_${id}`} title={titleOf(id)} desc={use.text} descTone="attention" keepDesc control={<span className={styles.ctl}>{children}{use.control}</span>} />;
}
