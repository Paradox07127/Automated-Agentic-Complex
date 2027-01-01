// The components downloaded when a choice first needs them: asked with the size where the choice is made, then downloaded and saved by
// the shell (app/electron/src/common/start-installs.ts), which also begins what a choice that is on needs.
import type { ReactNode } from 'react';
import { getBridge } from '../../bridge';
import { get, post } from '../../bridge/agentd';
import { type AppService, CARD_TABLE, offerOf, refusalOf, SERVICE_COMPONENT, type StartInstalls, VOICE_ENGINE, type WireComponentEntry, type WireComponentIndex, type WireComponentJob, type WireComponents } from '../../../../protocol/ui-bridge/components.mts';
import { nameOf, reasonText, sizeText } from '../../domain/components';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';
import { Btn } from '../../ui';
import { failure } from './api';
import type { Vals } from './fields';
import { type FirstUse, JobCtl, readInUse, readServiceSetup, serviceNotes, setFirstUse, useFirstUses } from './groups/Components';
import type { ConfirmSpec } from '../../shell/feedback';
import { SetRow } from './SetRow';
import styles from './groups/Components.module.css';

export type FirstUseId = typeof VOICE_ENGINE | typeof CARD_TABLE | (typeof SERVICE_COMPONENT)[AppService];
const serviceOf = (id: FirstUseId) => (Object.keys(SERVICE_COMPONENT) as AppService[]).find((s) => SERVICE_COMPONENT[s] === id);
const titleOf = (id: FirstUseId) => nameOf(id)!;

const unavailable = (reason: string, final = false): FirstUse => ({ job: null, note: i18next.t('settingsGroups:components.firstUse.unavailable', { reason }), final });

const notOffered = ({ url_set, state, reason }: WireComponentIndex) => unavailable(!url_set ? i18next.t('settingsGroups:components.firstUse.noIndex')
  : state === 'failed' && reason !== 'unpublished' ? reasonText('indexReason', reason ?? '').text
  : i18next.t('settingsGroups:components.firstUse.noVersion'), !url_set);
const failedInstall = (reason: string): FirstUse => ({ job: null, note: i18next.t('settingsGroups:components.installFailed', { reason }) });

/** Its row or 组件's is on screen: a failure shows there, any other one in a notice. */
const drawn = (id: string) => document.querySelector(`:is([id="set-use_${id}"], [id="set-comp_${id}"]):not([data-page-exit] *)`) !== null;
function end(id: string, at: FirstUse): void {
  setFirstUse(id, at);
  if (!drawn(id)) toast(`${nameOf(id) ?? id} │ ${at.note}`, { severity: 'danger' });
}

/** What to download of `id`, the index read again when it lists none; else why there is nothing. */
async function find(id: FirstUseId): Promise<WireComponentEntry | FirstUse> {
  try {
    let body = await get<WireComponents>('/components');
    if (!offerOf(body, id) && body.index.url_set) body = await post<WireComponents>('/components/refresh');
    return offerOf(body, id) ?? notOffered(refusalOf(body, id));
  } catch (e) {
    return unavailable(failure(e).text);
  }
}

/** Shows what the shell downloads. */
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
    void readInUse().then((used) => {
      const ready = gone.filter((id) => used?.some((c) => c.id === id && c.version === (before[id] as WireComponentJob).version));
      if (ready.length > 0) toast(i18next.t('settingsGroups:components.firstUse.installed', { title: ready.map((id) => nameOf(id) ?? id).join(i18next.t('settings:listSep')) }), { severity: 'success' });
      for (const id of gone) setFirstUse(id, null);
    });
  });
}

function cancel(id: FirstUseId): void {
  const title = titleOf(id);
  void getBridge().components.cancel(id).then(
    // False: the install ended first, and its choice is being saved.
    (stopped) => stopped && toast(i18next.t('settingsGroups:components.canceled', { title })),
    (e: unknown) => toast(i18next.t('settingsGroups:components.actFailed', { what: i18next.t('settingsGroups:components.action.cancel', { title }), error: failure(e).text }), { severity: 'danger' }),
  );
}

/** Whether `id` is there or not wanted: a service of the user's own needs none, and one with no version for this computer cannot wait for it. */
async function ready(id: FirstUseId): Promise<boolean> {
  const service = serviceOf(id);
  if (service) {
    const setup = await readServiceSetup(service).catch(() => null);
    return !setup?.app || !setup.off || setup.unpublished;
  }
  const used = await readInUse();
  return !used || used.some((c) => c.id === id);
}

/** Does `now` when the app has `id`; else asks to download it, and the shell saves `changes` once it is installed. Resolves what `now` does, false after an ask. */
export async function firstUse<T>(id: FirstUseId, ask: (spec: ConfirmSpec) => void, now: () => T | Promise<T>, changes: Vals, more?: ReactNode): Promise<T | false> {
  if (await ready(id)) return now();
  const at = useFirstUses.getState()[id];
  if (at && at.note === undefined) return false;
  setFirstUse(id, { job: null });
  const found = await find(id);
  if ('job' in found) {
    setFirstUse(id, found);
    return false;
  }
  setFirstUse(id, null);
  const service = serviceOf(id);
  ask({
    title: i18next.t('settingsGroups:components.firstUse.title', { title: titleOf(id) }),
    ...(service && { list: serviceNotes(service, found) }),
    note: <>{i18next.t('settingsGroups:components.firstUse.note', { size: sizeText(found.bytes) })} {more}</>,
    confirmLabel: i18next.t('settingsGroups:components.mocap.go'),
    onConfirm: () => void getBridge().components.install(id, changes).catch((e: unknown) => end(id, failedInstall(failure(e).text))),
  });
  return false;
}

/** Where a first use of `id` is, as a row under the choice, `children` beside its control; nothing to show, no row. `missing`: the choice is on and the app has no copy. */
export function FirstUseLine({ id, missing, onChoose, children }: { id: FirstUseId; missing: boolean; onChoose: () => void; children?: ReactNode }) {
  const at = useFirstUses((s) => s[id]);
  if (!at && !missing) return null;
  let desc: string | undefined, control: ReactNode;
  if (at?.job) control = <JobCtl job={at.job} title={titleOf(id)} onCancel={() => cancel(id)} />;
  else if (at && at.note === undefined) desc = i18next.t('settingsGroups:components.index.reading');
  else {
    desc = at?.note ?? i18next.t('settingsGroups:components.firstUse.needed');
    if (!at?.final) control = <Btn size="sm" onClick={onChoose}>{at ? i18next.t('common:actions.retry') : i18next.t('settingsGroups:components.firstUse.download')}</Btn>;
  }
  return <SetRow id={`use_${id}`} title={titleOf(id)} desc={desc} descTone="attention" keepDesc control={<span className={styles.ctl}>{children}{control}</span>} />;
}
