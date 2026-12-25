import { useState } from 'react';
import { create } from 'zustand';
import i18next from '../../../i18n';
import { failure, testModels, useServiceRecords } from '../api';
import { useSettings } from '../ctx';
import { modelTestText } from '../fields';

export interface TestResult { ok: boolean; text: string; note?: string | undefined; raw?: string; served?: number | null }

/** 测试连接 of a connection; its result, or a reply still out, shows only for the `rev` it ran on: it tested what was saved before. A test
 *  that throws reads `failed`, the service's own text (often raw JSON) as `raw`. */
export function useConnectionTest(rev: string, call: () => Promise<TestResult>, failed: (reason: string) => string, fallback?: string) {
  const [last, setLast] = useState<{ rev: string; result: TestResult } | null>(null);
  const [testing, setTesting] = useState(false);
  const runTest = async () => {
    setTesting(true);
    setLast(null);
    const result = await call().catch((e: unknown): TestResult => {
      const { text, reason } = failure(e, fallback);
      return { ok: false, text: failed(reason), raw: text.slice(reason.length + 1) };
    });
    setLast({ rev, result });
    setTesting(false);
  };
  return { test: last?.rev === rev ? last.result : null, testing, runTest };
}

/** API keys saved on any card: `has_key` stays true when one key replaces another. */
const useKeySaves = create(() => ({ n: 0 }));
export const keySaved = () => useKeySaves.setState((s) => ({ n: s.n + 1 }));

/** 测试 of the engine in use, over the way to its account that runs now. */
export function useModelTest() {
  const { model: { vals }, models, runtime, reload } = useSettings();
  const cfg = models?.backends[models.provider];
  // The compatible service's address is the shell's.
  const llm = useServiceRecords().data?.llm;
  const saves = useKeySaves((s) => s.n);
  const using = runtime?.wire.routes.chat.using;
  const signedIn = runtime?.runtimes.find((r) => r.id === runtime.selected)?.authenticated;
  const rev = [models?.provider, cfg?.pi_provider, cfg?.has_key, cfg?.model, cfg?.base_url, llm?.mode, llm?.url, saves, vals.provider, vals.acct, vals.mainModel, vals.kernel, vals.acpAgent, vals.exe, signedIn, using?.backend, using?.auth_source].join('\n');
  return useConnectionTest(rev, async () => {
    const r = await testModels();
    if (r.provider === 'compatible') reload('models');  // agentd filled in what the server says the model can do
    return { ok: true, text: i18next.t('settingsGroups:shared.connectedDetail', { detail: modelTestText(r) }), served: r.served_context_window };
  }, (error) => i18next.t('settingsGroups:shared.notConnected', { error }), i18next.t('settings:api.testFailed'));
}
