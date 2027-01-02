import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { dropLocalReads } from '../../../data/accessReset';
import { forgetSeenTurns } from '../../../data/conversations';
import { getBridge } from '../../../bridge';
import { AgentdCallError } from '../../../bridge/agentd';
import i18next from '../../../i18n';
import { appAction, bridgeReason, clearAttention, failure, forgetRecent, readReset, saveReset, type Range } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { Btn } from '../../../ui';
import type { ConfirmSpec } from '../../../shell/feedback';
import { defaultsOf } from '../native';
import { DELETE_WHAT, labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';

const RANGES: Range[] = ['15m', '1h', 'today'];

/** 屏幕感知's records: forget the last span of observations, or clear the whole activity record (each confirmed on the white card; through agentd). */
export function ForgetRows() {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro: groupRo, agentdOff, reload } = useSettings();
  const ro = groupRo || agentdOff;
  /** `run` resolves to the success line; a failure toasts its reason instead. */
  const ask = (spec: Pick<ConfirmSpec, 'title' | 'note' | 'confirmLabel'>, run: () => Promise<string>, failed: (error: string) => string) =>
    model.ask({
      ...spec,
      danger: true,
      alarm: t('data.noUndo'),
      onConfirm: () =>
        // The records may be gone even when the last disk cleanup fails.
        run().finally(() => reload('purged')).then(
          (done) => model.notify({ message: done, severity: 'success' }),
          (e) => model.notify({ message: failed(e instanceof AgentdCallError && e.code === 'delete_incomplete' ? t('data.incomplete') : failure(e).text), severity: 'danger' }),
        ),
    });
  return (
    <>
      <SetRow
        id="delrecent"
        title={labelOf('delrecent')}
        desc={i18next.t('settings:outbound.erase.recent')}
        control={RANGES.map((range) => {
          const x = t(`data.range.${range}`);
          return (
            <Btn key={range} disabled={ro} disabledReason={agentdOff ? t('shared.agentdOff') : undefined} onClick={() => ask(
                { title: t('data.recent.title', { span: x }), note: t('data.recent.note', { span: x }), confirmLabel: t('common:actions.delete') },
                async () => t('data.deletedRecent', { span: x, count: Object.values(await forgetRecent(range)).reduce((a, b) => a + b, 0) }),
                (error) => t('data.deleteFailed', { error }),
              )}>
              {x}
            </Btn>
          );
        })}
      />
      <SetRow
        id="delact"
        title={labelOf('delact')}
        desc={i18next.t('settings:outbound.erase.act')}
        control={
          <Btn variant="danger" tail="del" disabled={ro} disabledReason={agentdOff ? t('shared.agentdOff') : undefined} onClick={() => ask(
              { title: t('data.all.title'), note: t('data.all.note'), confirmLabel: t('data.all.confirm') },
              () => clearAttention().then((r) => t('data.cleared', { activity: r.deleted, trace: r.trace_deleted })),
              (error) => t('data.clearFailed', { error }),
            )}>
            {t('data.clearButton')}
          </Btn>
        }
      />
    </>
  );
}

/** How long history stays and where, then every way to delete, each confirmed first. */
export function DataSections() {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro: groupRo } = useSettings();
  const c = useControls();
  const bridge = getBridge();
  const client = useQueryClient();
  const wipe = () =>
    model.ask({
      title: t('data.wipe.title'),
      danger: true,
      alarm: t('data.noUndo'),
      list: [t('data.wipe.memory'), t('data.wipe.tasks'), t('data.wipe.logs')],
      note: t('data.wipe.note'),
      confirmLabel: t('data.wipe.confirm'),
      onConfirm: () =>
        bridge.settings.wipeLocalData().finally(() => dropLocalReads(client)).then(
          () => {
            forgetSeenTurns();
            model.notify({ message: t('data.wipe.done'), severity: 'success' });
          },
          (e) => model.notify({ message: t('data.wipe.failed', { reason: bridgeReason(e) }), severity: 'danger' }),
        ),
    });

  return (
    <>
      <SetSection title={t('data.retention')}>
        <SetRow id="archive" title={labelOf('archive')} desc={t('data.archiveDesc')} control={c.choice('archive')} />
        <SetRow
          id="datadir"
          title={labelOf('datadir')}
          desc={t('data.datadirDesc')}
          control={
            <Btn
              size="sm"
              go
              onClick={() =>
                void appAction(model.notify, 'open_data_folder', t('data.folderUnsupported'), (reason) => t('data.folderFailed', { reason })).then((ok) => ok && model.notify({ message: t('data.folderOpened') }))
              }
            >
              {t('common:actions.open')}
            </Btn>
          }
        />
      </SetSection>

      <SetSection title={t('data.cleanup')}>
        <ForgetRows />
        <SetRow
          id="delall"
          title={labelOf('delall')}
          desc={i18next.t('settings:outbound.erase.all')}
          control={
            <Btn variant="danger" size="sm" tail="del" disabled={groupRo} disabledReason={t('shared.cantOperate')} onClick={wipe}>
              {t('data.deleteAllButton')}
            </Btn>
          }
        />
      </SetSection>
    </>
  );
}

/** What `GET /settings/reset` names: a page row, or `less`, the feedback that made her say less of a kind. */
const plainLabel = (row: string) => (row === 'less' ? i18next.t('surfaces:bubble.vote.less') : labelOf(row));

/** 恢复全部默认设置: every setting but the ones the note names, agentd's plain ones too while it runs, confirmed on the white card. */
export function ResetRow() {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro: groupRo, native, agentdOff, reload } = useSettings();
  const failed = (e: unknown) => model.notify({ message: t('data.reset.failed', { error: failure(e).text }), severity: 'danger' });
  /** The confirm lists what this reset really changes: schema defaults turn some reading switches on and others off. */
  const reset = async () => {
    // The key is off until `native` is read.
    const { rows } = native!;
    const defaults = defaultsOf(native!);
    const plain = agentdOff ? [] : await readReset().catch((e) => (model.notify({ message: t('data.reset.unread', { error: failure(e).text }), severity: 'danger' }), null));
    if (!plain) return;
    const changes = Object.entries(defaults).filter(([id, v]) => model.vals[id] !== v);
    if (changes.length + plain.length === 0) return model.notify({ message: t('data.reset.alreadyDefault') });
    // `mute` is shown inverted as Read Replies Aloud, so resetting it to false turns the switch on.
    const names = (to: boolean) => changes.filter(([id, v]) => typeof v === 'boolean' && (id === 'mute' ? !v : v) === to).map(([id]) => labelOf(id));
    const web = model.vals.webAccess === 'off';
    const on = [...names(true), ...(web ? [labelOf('webAccess')] : [])];
    const off = names(false);
    const other = [...new Set([...changes.filter(([id, v]) => typeof v !== 'boolean' && !(web && id === 'webAccess')).map(([id]) => labelOf(id)), ...plain.map(plainLabel)])];
    const sep = t('shared.listSep');
    const gone = changes.filter(([id, v]) => v === false && rows[id]?.destructive).map(([id]) => DELETE_WHAT[id] ?? labelOf(id));
    model.ask({
      title: t('data.reset.title'),
      danger: gone.length > 0,
      alarm: gone.length ? t('data.noUndo') : undefined,
      list: [gone.length ? t('data.reset.warnGone', { items: gone.join(sep) }) : t('data.reset.warnCount', { count: changes.length + plain.length }), on.length ? t('data.reset.turnOn', { names: on.join(sep) }) : '', off.length ? t('data.reset.turnOff', { names: off.join(sep) }) : '', other.length ? t('data.reset.other', { names: other.join(sep) }) : ''].filter(Boolean),
      note: agentdOff ? `${t('data.reset.note')} ${t('data.reset.noteOffline')}` : t('data.reset.note'),
      confirmLabel: t('common:actions.resetToDefault'),
      onConfirm: async () => {
        // agentd first: a saved plug-in switch restarts it.
        const agentd = plain.length === 0 || (await saveReset().then(() => (reload('runtime'), true), (e) => (failed(e), false)));
        const res = await model.resetTo(defaults);
        if (res.saved && !res.notApplied && agentd) model.notify({ message: t('data.reset.done'), severity: 'success' });
      },
    });
  };

  return (
    <SetRow
      id="reset"
      title={labelOf('reset')}
      desc={t('data.reset.desc')}
      control={
        <Btn size="sm" disabled={groupRo || !native} disabledReason={t('data.reset.cantReadCurrent')} onClick={() => void reset()}>
          {t('data.reset.button')}
        </Btn>
      }
    />
  );
}
