import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { useRuntimeSnapshot } from '../../../data/runtimeSnapshot';
import { useDevMode } from '../../../shell/devMode';
import { Region, type RegionSource } from '../../../ui';
import { readServices } from '../api';
import { useSettings } from '../ctx';
import { SERVICE_NAME } from '../servicesDraft';
import type { Components } from './Components';
import { ServicesGroup, type ServiceAct, type ServiceCard } from './Services';
import { SERVICE_IDS, type ServiceId, type ServiceRecord } from '../../../../../protocol/ui-bridge/shell.mts';

/** One per page: app.runtime and the records are read again after each 应用. */
export function useServices() {
  const { t } = useTranslation('settingsGroups');
  const { model, goPage } = useSettings();
  const devMode = useDevMode();
  const [records, setRecords] = useState<RegionSource<Record<ServiceId, ServiceRecord>>>({ status: 'pending', data: undefined });
  const [busy, setBusy] = useState(false);
  const [runtime, rereadRuntimes] = useRuntimeSnapshot();

  const read = useCallback(
    () =>
      readServices().then(
        (data) => setRecords({ status: 'success', data, dataUpdatedAt: Date.now() }),
        (error: unknown) => setRecords((q) => ({ ...q, status: 'error', error })),
      ),
    [],
  );
  const applied = SERVICE_IDS.map((id) => model.vals[`svc_${id}`]).join('\n');
  useEffect(() => {
    void read();
    rereadRuntimes();
  }, [read, rereadRuntimes, applied]);

  const run = async (act: ServiceAct, id: ServiceId) => {
    setBusy(true);
    const name = SERVICE_NAME[id];
    const failed = t(`servicesData.failed.${act}`, { name });
    // A start can take longer than ten seconds; the line stays until the result replaces it.
    model.notify({ message: t(`servicesData.pending.${act}`, { name }), persistent: true });
    try {
      const r = await getBridge().services[act](id);
      const reason = r.ok ? null : r.error !== 'ensure_failed' && r.error !== 'stop_failed' ? r.error : r.line ? null : 'unknown';
      const head = r.ok ? t(`servicesData.done.${act}`, { name }) : reason ? t('shared.withDetail', { text: failed, detail: t(`servicesData.reason.${reason}`) }) : failed;
      model.notify({ message: [head, r.line].filter(Boolean).join(' │ '), ...(r.ok ? { severity: 'success' as const } : { severity: 'danger' as const, persistent: true }) });
      rereadRuntimes();
    } catch {
      model.notify({ message: t('shared.withDetail', { text: failed, detail: t('servicesData.noReply') }), severity: 'danger', persistent: true });
    }
    setBusy(false);
  };

  return {
    records: { ...records, refetch: read },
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
