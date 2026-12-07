import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import type { RuntimeSnapshot } from '../../../bridge/runtimeSnapshot';
import type { ServiceActionResult, ServiceId, ServiceRecord } from '../../../bridge/services';
import { Region, type RegionSource } from '../../../ui';
import { readServices } from '../api';
import { useSettings } from '../ctx';
import { SERVICE_NAME } from '../servicesDraft';
import { ComponentsSection, useComponents } from './Components';
import { NetworkSection } from './Network';
import { ServicesGroup } from './Services';

type Act = 'start' | 'stop' | 'restart';
/** ensure_failed and stop_failed say nothing beyond the verb; the script's line, when there is one, says why. */
const ACT_REASON: Record<Extract<ServiceActionResult, { ok: false }>['error'], 'not_supervised' | 'unknown_service' | 'plugin_off' | null> = {
  not_supervised: 'not_supervised',
  unknown_service: 'unknown_service',
  plugin_off: 'plugin_off',
  ensure_failed: null,
  stop_failed: null,
};

/** app.runtime's `services`, kept current, and a read again after an op; null until read. */
function useServiceRuntimes(): [RuntimeSnapshot['services'] | null, () => void] {
  const [services, setServices] = useState<RuntimeSnapshot['services'] | null>(null);
  useEffect(() => {
    const bridge = getBridge();
    let live = true;
    bridge.app.runtime().then(
      (r) => live && setServices((prev) => prev ?? r.services),
      () => {},
    );
    const off = bridge.app.onRuntime((r) => setServices(r.services));
    return () => {
      live = false;
      off();
    };
  }, []);
  const reread = useCallback(() => void getBridge().app.runtime().then((r) => setServices(r.services), () => {}), []);
  return [services, reread];
}

/** 服务: config.json's `services` through the shell's `services.*`, with each one's state from app.runtime; read again after each 应用.
 *  Then 组件 and 网络, which do not wait for the services' read; the voice card shows the built-in engine of 组件's read. */
export function ServicesData() {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, goPage } = useSettings();
  const [records, setRecords] = useState<RegionSource<Record<ServiceId, ServiceRecord>>>({ status: 'pending', data: undefined });
  const [busy, setBusy] = useState(false);
  const [runtimes, rereadRuntimes] = useServiceRuntimes();
  const components = useComponents();

  const read = useCallback(
    () =>
      readServices().then(
        (data) => setRecords({ status: 'success', data, dataUpdatedAt: Date.now() }),
        (error: unknown) => setRecords((q) => ({ ...q, status: 'error', error })),
      ),
    [],
  );
  // The bottom bar's 应用 writes what it saved into the model: the record and its state are read again.
  const applied = [model.vals.svc_tts, model.vals.svc_tts_api, model.vals.svc_tts_openai, model.vals.svc_motion, model.vals.svc_mocap, model.vals.svc_llm].join('\n');
  useEffect(() => {
    void read();
    rereadRuntimes();
  }, [read, rereadRuntimes, applied]);

  const run = (act: Act) => async (id: ServiceId) => {
    setBusy(true);
    const name = SERVICE_NAME[id];
    const failed = t(`servicesData.failed.${act}`, { name });
    try {
      const r = await getBridge().services[act](id);
      const reason = r.ok ? null : ACT_REASON[r.error];
      const head = r.ok ? t(`servicesData.done.${act}`, { name }) : reason ? t('shared.withDetail', { text: failed, detail: t(`servicesData.reason.${reason}`) }) : failed;
      model.notify({ message: [head, r.line].filter(Boolean).join(' │ '), ...(r.ok ? { severity: 'success' as const } : { severity: 'danger' as const, persistent: true }) });
      rereadRuntimes();
    } catch {
      model.notify({ message: t('shared.withDetail', { text: failed, detail: t('servicesData.noReply') }), severity: 'danger', persistent: true });
    }
    setBusy(false);
  };

  return (
    <>
      <Region q={{ ...records, refetch: read }} what={t('services.section')} reserve={{ rows: 6 }}>
        {(data) => (
          <ServicesGroup
            records={data}
            runtimes={{
              tts: runtimes?.tts ?? null, tts_api: runtimes?.tts_api ?? null, tts_openai: runtimes?.tts_openai ?? null,
              motion: runtimes?.motion ?? null, mocap: runtimes?.mocap ?? null, llm: runtimes?.llm ?? null,
            }}
            components={components}
            onStart={(id) => void run('start')(id)}
            onStop={(id) => void run('stop')(id)}
            onRestart={(id) => void run('restart')(id)}
            onLogs={() => goPage({ page: 'diag', tab: 'logs', src: 'services' })}
            disabled={ro || busy}
          />
        )}
      </Region>
      <ComponentsSection c={components} />
      <NetworkSection />
    </>
  );
}
