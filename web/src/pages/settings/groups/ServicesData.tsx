import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import type { ServiceActionResult } from '../../../bridge/services';
import { useRuntimeSnapshot } from '../../../data/runtimeSnapshot';
import { useDevMode } from '../../../shell/devMode';
import { Region, type RegionSource } from '../../../ui';
import { readServices } from '../api';
import { useSettings } from '../ctx';
import { SERVICE_NAME } from '../servicesDraft';
import type { Components } from './Components';
import { ServicesGroup, type ServiceCard } from './Services';
import { SERVICE_IDS, type ServiceId, type ServiceRecord } from '../../../../../protocol/ui-bridge/shell.mts';

type Act = 'start' | 'stop' | 'restart';
/** ensure_failed and stop_failed say nothing beyond the verb; the script's line, when there is one, says why, else the reason is unknown. */
const ACT_REASON: Record<Extract<ServiceActionResult, { ok: false }>['error'], 'not_supervised' | 'unknown_service' | 'plugin_off' | null> = {
  not_supervised: 'not_supervised',
  unknown_service: 'unknown_service',
  plugin_off: 'plugin_off',
  ensure_failed: null,
  stop_failed: null,
};

/** config.json's `services` through the shell's `services.*`, with each one's state from app.runtime; read again after each 应用. One per page. */
export function useServices() {
  const { t } = useTranslation('settingsGroups');
  const { model, goPage } = useSettings();
  const devMode = useDevMode();
  const [records, setRecords] = useState<RegionSource<Record<ServiceId, ServiceRecord>>>({ status: 'pending', data: undefined });
  const [busy, setBusy] = useState(false);
  // app.runtime's `services`, read again after an op.
  const [runtime, rereadRuntimes] = useRuntimeSnapshot();
  const runtimes = runtime?.services;

  const read = useCallback(
    () =>
      readServices().then(
        (data) => setRecords({ status: 'success', data, dataUpdatedAt: Date.now() }),
        (error: unknown) => setRecords((q) => ({ ...q, status: 'error', error })),
      ),
    [],
  );
  // The bottom bar's 应用 writes what it saved into the model: the record and its state are read again.
  const applied = SERVICE_IDS.map((id) => model.vals[`svc_${id}`]).join('\n');
  useEffect(() => {
    void read();
    rereadRuntimes();
  }, [read, rereadRuntimes, applied]);

  const run = (act: Act) => async (id: ServiceId) => {
    setBusy(true);
    const name = SERVICE_NAME[id];
    const failed = t(`servicesData.failed.${act}`, { name });
    // A start can take longer than ten seconds; the line stays until the result replaces it.
    model.notify({ message: t(`servicesData.pending.${act}`, { name }), persistent: true });
    try {
      const r = await getBridge().services[act](id);
      const reason = r.ok ? null : (ACT_REASON[r.error] ?? (r.line ? null : 'unknown'));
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
    runtimes: {
      tts: runtimes?.tts ?? null, tts_api: runtimes?.tts_api ?? null, tts_openai: runtimes?.tts_openai ?? null, tts_breeze: runtimes?.tts_breeze ?? null,
      motion: runtimes?.motion ?? null, mocap: runtimes?.mocap ?? null, llm: runtimes?.llm ?? null,
    },
    busy,
    onStart: (id: ServiceId) => void run('start')(id),
    onStop: (id: ServiceId) => void run('stop')(id),
    onRestart: (id: ServiceId) => void run('restart')(id),
    onLogs: devMode ? () => goPage({ page: 'diag', tab: 'logs', src: 'services' }) : undefined,
  };
}

export type Services = ReturnType<typeof useServices>;

/** The cards `ids` under the services' read; the voice card shows the built-in engine of 组件's read. */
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
