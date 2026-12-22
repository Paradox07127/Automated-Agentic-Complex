import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { failure, testModels } from '../api';
import { modelTestText } from '../fields';

/** 测试 of the model connection in use (Pi's own); the result clears when `saved`, the saved service it describes, changes. */
export function useModelTest(saved: string) {
  const { t } = useTranslation('settingsGroups');
  const [test, setTest] = useState<{ ok: boolean; text: string; note?: string } | null>(null);
  const [testing, setTesting] = useState(false);
  useEffect(() => setTest(null), [saved]);
  const runTest = async () => {
    setTesting(true);
    setTest(null);
    try {
      const r = await testModels();
      setTest({ ok: r.ok, text: r.ok ? t('shared.connectedDetail', { detail: modelTestText(r) }) : t('shared.notConnected', { error: modelTestText(r) || t('shared.unknownReason') }) });
    } catch (e) {
      // The service's own text (often raw JSON) goes on the line under the tag, so it never pushes the reason out of view.
      const f = failure(e);
      setTest({ ok: false, text: t('shared.notConnected', { error: f.reason }), ...(f.text !== f.reason ? { note: f.text.slice(f.reason.length + 1) } : {}) });
    }
    setTesting(false);
  };
  return { test, testing, runTest };
}
