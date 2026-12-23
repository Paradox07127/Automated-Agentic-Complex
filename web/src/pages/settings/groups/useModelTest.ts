import { useEffect, useRef, useState } from 'react';
import i18next from '../../../i18n';
import { failure, testModels } from '../api';
import { modelTestText } from '../fields';

export interface TestResult { ok: boolean; text: string; note?: string | undefined; raw?: string; served?: number | null }

/** 测试连接 of a connection; its result, or a reply still out, is dropped when `rev` changes: it tested what was saved before. A test
 *  that throws reads `failed`, the service's own text (often raw JSON) as `raw`. */
export function useConnectionTest(rev: string, call: () => Promise<TestResult>, failed: (reason: string) => string, fallback?: string) {
  const [test, setTest] = useState<TestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const current = useRef(rev);
  useEffect(() => {
    current.current = rev;
    setTest(null);
  }, [rev]);
  const runTest = async () => {
    setTesting(true);
    setTest(null);
    const result = await call().catch((e: unknown): TestResult => {
      const { text, reason } = failure(e, fallback);
      return { ok: false, text: failed(reason), raw: text.slice(reason.length + 1) };
    });
    if (current.current === rev) setTest(result);
    setTesting(false);
  };
  return { test, testing, runTest };
}

/** 测试 of the model connection in use (Pi's own); `saved` describes the saved service. */
export function useModelTest(saved: string) {
  return useConnectionTest(saved, async () => {
    const r = await testModels();
    return { ok: true, text: i18next.t('settingsGroups:shared.connectedDetail', { detail: modelTestText(r) }), served: r.served_context_window };
  }, (error) => i18next.t('settingsGroups:shared.notConnected', { error }), i18next.t('settings:api.testFailed'));
}
