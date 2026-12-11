import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { failure, testModels } from '../api';
import { modelTestText } from '../fields';

/** 测试 of the model connection in use (Pi's own); the result clears when `saved`, the saved service it describes, changes. */
export function useModelTest(saved: string) {
  const { t } = useTranslation('settingsGroups');
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  useEffect(() => setTest(null), [saved]);
  const runTest = async () => {
    setTesting(true);
    try {
      const r = await testModels();
      setTest({ ok: r.ok, text: t('shared.connectedDetail', { detail: modelTestText(r) }) });
    } catch (e) {
      setTest({ ok: false, text: t('shared.notConnected', { error: failure(e).text }) });
    }
    setTesting(false);
  };
  return { test, testing, runTest };
}
