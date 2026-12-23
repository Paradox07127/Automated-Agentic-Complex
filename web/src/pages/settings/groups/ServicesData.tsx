import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { useRuntimeSnapshot } from '../../../data/runtimeSnapshot';
import { useDevMode } from '../../../shell/devMode';
import { Region } from '../../../ui';
import { useServiceRecords } from '../api';
import { useSettings } from '../ctx';
import { serviceName } from '../servicesDraft';
import type { Components } from './Components';
import { ServicesGroup, type ServiceAct, type ServiceCard } from './Services';
import type { ServiceId } from '../../../../../protocol/ui-bridge/shell.mts';

/** One per page: app.runtime is read again after each read of the records, which a save of one asks for. */
export function useServices() {
  const { t } = useTranslation('settingsGroups');
  const { model, goPage } = useSettings();
  const devMode = useDevMode();
  const [busy, setBusy] = useState(false);
  const [runtime, rereadRuntimes] = useRuntimeSnapshot();
  const records = useServiceRecords();
  const { dataUpdatedAt } = records;
  useEffect(() => rereadRuntimes(), [rereadRuntimes, dataUpdatedAt]);

  const run = async (act: ServiceAct, id: ServiceId) => {
    setBusy(true);
    const name = serviceName(id);
    const failed = t(`servicesData.failed.${act}`, { name });
    model.notify({ message: t(`servicesData.pending.${act}`, { name }) });
    try {
      const r = await getBridge().services[act](id);
      const message = r.ok ? t(`servicesData.done.${act}`, { name }) : t('shared.withDetail', { text: failed, detail: t(`servicesData.reason.${r.error}`) });
      model.notify({ message, severity: r.ok ? 'success' : 'danger' });
      rereadRuntimes();
    } catch {
      model.notify({ message: t('shared.withDetail', { text: failed, detail: t('servicesData.noReply') }), severity: 'danger' });
    }
    setBusy(false);
  };

  return {
    records,
    runtimes: runtime?.services ?? {},
    busy,
    onRun: (act: ServiceAct, id: ServiceId) => void run(act, id),
    onLogs: devMode ? () => goPage({ page: 'diag', tab: 'logs', src: 'services' }) : undefined,
  };
}

export type Services = ReturnType<typeof useServices>;

export function ServiceCards({ s, ids, components }: { s: Services; ids: readonly ServiceCard[]; components?: Components }) {
  const { t } = useTranslation('settingsGroups');
  const { ro } = useSettings();
  const { records, busy, ...on } = s;
  return (
    <Region q={records} what={t('services.section')} reserve={{ rows: 6 }}>
      {(data) => <ServicesGroup ids={ids} records={data} components={components} {...on} disabled={ro || busy} />}
    </Region>
  );
}
