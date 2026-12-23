import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { failure, testModels } from '../api';
import { modelTestText } from '../fields';

/** 测试 of the model connection in use (Pi's own); the result clears when `saved`, the saved service it describes, changes, and a reply for an earlier `saved` is dropped. */
export function useModelTest(saved: string) {
  const { t } = useTranslation('settingsGroups');
  const [test, setTest] = useState<{ ok: boolean; text: string; note?: string; served?: number } | null>(null);
  const [testing, setTesting] = useState(false);
  const current = useRef(saved);
  useEffect(() => {
    current.current = saved;
    setTest(null);
  }, [saved]);
  const runTest = async () => {
    const asked = saved;
    setTesting(true);
    setTest(null);
    let result: { ok: boolean; text: string; note?: string; served?: number };
    try {
      const r = await testModels();
      result = { ok: r.ok, text: r.ok ? t('shared.connectedDetail', { detail: modelTestText(r) }) : t('shared.notConnected', { error: modelTestText(r) || t('shared.unknownReason') }), ...(r.served_context_window != null ? { served: r.served_context_window } : {}) };
    } catch (e) {
      // The service's own text (often raw JSON) goes to a folded 详情 under the tag, so it never pushes the reason out of view.
      const f = failure(e, i18next.t('settings:api.testFailed'));
      result = { ok: false, text: t('shared.notConnected', { error: f.reason }), ...(f.text !== f.reason ? { note: f.text.slice(f.reason.length + 1) } : {}) };
    }
    if (current.current === asked) setTest(result);
    setTesting(false);
  };
  return { test, testing, runTest };
}
