import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { AgentdCallError } from '../../../bridge/agentd';
import { bridgeFailure, codeText } from '../../../domain/errorText';
import i18next from '../../../i18n';
import { clearAttention, failure, forgetRecent, type Range } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { ARCHIVE } from '../fields';
import { Btn } from '../../../ui';
import type { ConfirmSpec } from '../model';
import { defaultsOf } from '../native';
import { FeatureJumpRow } from '../FeatureJumpRow';
import { DELETE_WHAT, labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';

/** Confirm texts keep the exact deletion scope. */
function dataConfirm(id: 'delrecent' | 'delact', span?: string): Omit<ConfirmSpec, 'onConfirm'> {
  const warning = i18next.t('settingsGroups:data.noUndo');
  if (id === 'delrecent') {
    return { title: i18next.t('settingsGroups:data.recent.title', { span: span ?? '' }), danger: true, warning, note: i18next.t('settingsGroups:data.recent.note', { span: span ?? '' }), confirmLabel: i18next.t('common:actions.delete') };
  }
  return { title: i18next.t('settingsGroups:data.all.title'), danger: true, warning, note: i18next.t('settingsGroups:data.all.note'), confirmLabel: i18next.t('settingsGroups:data.all.confirm') };
}

/** What 删除所有本地数据 removes and keeps (main/ops/settings.ts wipeLocalData). */
export const WIPE: Omit<ConfirmSpec, 'onConfirm'> = {
  get title() {
    return i18next.t('settingsGroups:data.wipe.title');
  },
  danger: true,
  get warning() {
    return i18next.t('settingsGroups:data.noUndo');
  },
  get list() {
    return [i18next.t('settingsGroups:data.wipe.memory'), i18next.t('settingsGroups:data.wipe.tasks'), i18next.t('settingsGroups:data.wipe.logs')];
  },
  get note() {
    return i18next.t('settingsGroups:data.wipe.note');
  },
  get confirmLabel() {
    return i18next.t('settingsGroups:data.wipe.confirm');
  },
};

const RANGES: Range[] = ['15m', '1h', 'today'];

/** Groups 恢复默认 resets; the kernel and model rows, the login item and the character page stay. */
const RESET_GROUPS = ['speak', 'keys', 'privacy', 'plugins', 'display'];

const sum = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0);

/** A rejected bridge op's reason in words; its detail is the shell's raw error, so it is not shown. */
const reasonOf = (e: unknown) => codeText(bridgeFailure(e).code) ?? i18next.t('settingsGroups:shared.unknownReason');

/** 屏幕感知's records: forget the last span of observations, or clear the whole activity record (each confirmed on the white card; through agentd). */
export function ForgetRows() {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro: groupRo, agentdOff, reload } = useSettings();
  const ro = groupRo || agentdOff;
  /** `run` resolves to the success line; a failure toasts its reason instead. */
  const ask = (spec: Omit<ConfirmSpec, 'onConfirm'>, run: () => Promise<string>, failed: (error: string) => string) =>
    model.ask({
      ...spec,
      onConfirm: () =>
        run().then(
          (done) => {
            // agentd sends no feed reset for these deletes, so cached overview and palette reads would still show them.
            reload('purged');
            model.notify({ message: done, severity: 'success' });
          },
          (e) => model.notify({ message: failed(e instanceof AgentdCallError && e.code === 'delete_incomplete' ? t('data.incomplete') : failure(e).text), severity: 'danger', persistent: true }),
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
            <Btn key={range} disabled={ro} disabledReason={agentdOff ? t('shared.agentdOff') : undefined} onClick={() => ask(dataConfirm('delrecent', x), async () => t('data.deletedRecent', { span: x, count: sum(await forgetRecent(range)) }), (error) => t('data.deleteFailed', { error }))}>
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
          <Btn variant="danger" disabled={ro} disabledReason={agentdOff ? t('shared.agentdOff') : undefined} onClick={() => ask(dataConfirm('delact'), () => clearAttention().then((r) => t('data.cleared', { activity: r.deleted, trace: r.trace_deleted })), (error) => t('data.clearFailed', { error }))}>
            {t('data.clearButton')}
          </Btn>
        }
      />
    </>
  );
}

/** 隐私与数据's data sections: how long history stays and where, then every way to delete (each confirmed on the white card);
 *  屏幕感知's records are deleted here as in its details on 功能. */
export function DataSections() {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro: groupRo } = useSettings();
  const c = useControls();
  const bridge = getBridge();
  const wipe = () =>
    model.ask({
      ...WIPE,
      onConfirm: () =>
        bridge.settings.wipeLocalData().then(
          () => model.notify({ message: t('data.wipe.done'), severity: 'success' }),
          (e) => model.notify({ message: t('data.wipe.failed', { reason: reasonOf(e) }), severity: 'danger', persistent: true }),
        ),
    });

  return (
    <>
      <SetSection title={t('data.retention')}>
        <SetRow id="archive" title={labelOf('archive')} desc={t('data.archiveDesc')} control={c.seg('archive', ARCHIVE)} />
        <SetRow
          id="datadir"
          title={labelOf('datadir')}
          desc={t('data.datadirDesc')}
          control={
            <Btn
              size="sm"
              go
              onClick={() =>
                void bridge.app.action('open_data_folder').then(
                  () => model.notify({ message: t('data.folderOpened') }),
                  (e) =>
                    bridgeFailure(e).code === 'not_implemented'
                      ? model.notify({ message: t('data.folderUnsupported'), severity: 'warning' })
                      : model.notify({ message: t('data.folderFailed', { reason: reasonOf(e) }), severity: 'danger', persistent: true }),
                )
              }
            >
              {t('common:actions.open')}
            </Btn>
          }
        />
      </SetSection>

      <SetSection title={t('data.cleanup')}>
        <FeatureJumpRow
          plugin="screen_awareness"
          id="feature-screen_awareness-records"
          title={i18next.t('settings:featureBoard.jump.records', { name: labelOf('plugins.screen_awareness') })}
          desc={i18next.t('settings:featureBoard.jump.recordsDesc')}
        />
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

/** 恢复默认设置: config.json's rows back to their defaults, confirmed on the white card; works without agentd. */
export function ResetRow() {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro: groupRo, native } = useSettings();
  /** The confirm lists what this reset really changes: schema defaults turn some reading switches on and others off. */
  const reset = () => {
    if (!native) return model.notify({ message: t('data.reset.cantRead'), severity: 'danger', persistent: true });
    const changes = Object.entries(defaultsOf(native, RESET_GROUPS)).filter(([id, v]) => model.vals[id] !== v);
    if (changes.length === 0) return model.notify({ message: t('data.reset.alreadyDefault') });
    const names = (to: boolean) => changes.filter(([, v]) => v === to).map(([id]) => labelOf(id));
    const on = names(true);
    const off = names(false);
    const other = changes.length - on.length - off.length;
    const sep = t('shared.listSep');
    const gone = changes.filter(([id, v]) => v === false && native.rows[id]?.destructive).map(([id]) => DELETE_WHAT[id] ?? labelOf(id));
    model.ask({
      title: t('data.reset.title'),
      danger: gone.length > 0,
      warning: gone.length ? t('data.reset.warnGone', { items: gone.join(sep) }) : t('data.reset.warnCount', { count: changes.length }),
      list: [on.length ? t('data.reset.turnOn', { names: on.join(sep) }) : '', off.length ? t('data.reset.turnOff', { names: off.join(sep) }) : '', other ? t('data.reset.other', { count: other }) : ''].filter(Boolean),
      note: t('data.reset.note'),
      confirmLabel: t('common:actions.resetToDefault'),
      onConfirm: async () => {
        if (await model.resetTo(defaultsOf(native, RESET_GROUPS))) model.notify({ message: t('data.reset.done'), severity: 'success' });
      },
    });
  };

  return (
    <SetRow
      id="reset"
      title={labelOf('reset')}
      desc={t('data.reset.desc')}
      control={
        <Btn size="sm" disabled={groupRo || !native} disabledReason={t('data.reset.cantReadCurrent')} onClick={reset}>
          {t('data.reset.button')}
        </Btn>
      }
    />
  );
}
