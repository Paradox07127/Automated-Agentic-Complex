import { useCallback, useEffect, useRef, useState } from 'react';
import { AgentdCallError, cancelVoiceBase, readVoiceBase, retryVoiceBase, testVoice } from '../../bridge/agentd';
import type { WireVoiceBase } from '../../domain/wire';
import i18next from '../../i18n';
import { useDemo } from '../../shell/demo';
import { failure } from '../settings/api';
import { voiceTestFailure } from '../settings/groups/SpeakService';
import { demoVoiceBase } from './demo';
import { backendReachable } from './useGuideBackend';
import type { GuideSettings } from './useGuideSettings';

const POLL_MS = 1000;

export interface GuideVoice {
  /** The built-in engine's base model; null while another provider speaks. */
  base: WireVoiceBase | null;
  download: () => void;
  cancel: () => void;
  test: { state: 'idle' | 'testing' | 'ok' | 'bad'; text: string };
  runTest: () => void;
}

const IDLE: GuideVoice['test'] = { state: 'idle', text: '' };

/** The base model's download and the voice test, kept over the guide's steps. A download the user asked for goes on after a restart of
 *  agentd (the first character, a kernel switch), and once it is there the voice is tested as soon as a character has one. */
export function useGuideVoice(g: GuideSettings, on: boolean, hasVoice: boolean): GuideVoice {
  const { demo } = useDemo();
  const preview = !window.agenticComplex;
  const { reload, diag } = g.ctx;
  const { notify } = g.ctx.model;
  const live = on && backendReachable(g.backendStatus);
  const [base, setBase] = useState<WireVoiceBase | null>(null);
  const [test, setTest] = useState(IDLE);
  const wanted = useRef(false);
  const [testDue, setTestDue] = useState(false);

  const read = useCallback(
    () =>
      readVoiceBase().then(
        (b) => setBase(preview ? demoVoiceBase(demo, b) : b),
        () => setBase(preview ? demoVoiceBase(demo, null) : null),
      ),
    [preview, demo],
  );
  const download = useCallback(() => {
    wanted.current = true;
    retryVoiceBase().then(setBase, (e: unknown) => {
      wanted.current = false;
      notify({ message: i18next.t('onboarding:voice.downloadFailed', { reason: failure(e).text }), severity: 'danger', persistent: true });
    });
  }, [notify]);
  const cancel = useCallback(() => {
    wanted.current = false;
    cancelVoiceBase().then(setBase, (e: unknown) => notify({ message: i18next.t('onboarding:voice.cancelFailed', { reason: failure(e).text }), severity: 'danger', persistent: true }));
  }, [notify]);

  useEffect(() => {
    if (live) void read();
  }, [live, diag.agentdStartedAt, read]);
  useEffect(() => {
    if (!live || !base || preview) return;
    if (base.state === 'absent' && wanted.current) return download();
    if (base.state === 'ready' && wanted.current) {
      setTestDue(true);
      reload('diag');
    }
    if (base.state === 'ready' || base.state === 'failed') wanted.current = false;
    if (base.state !== 'downloading' && base.state !== 'verifying') return;
    const t = window.setTimeout(() => void read(), POLL_MS);
    return () => window.clearTimeout(t);
  }, [live, base, preview, download, read, reload]);

  const runTest = useCallback(() => {
    setTestDue(false);
    setTest({ state: 'testing', text: '' });
    testVoice({}).then(
      (r) => {
        setTest(r.ok ? { state: 'ok', text: i18next.t('onboarding:voice.testOk', { seconds: ((r.total_ms ?? 0) / 1000).toFixed(1) }) } : { state: 'bad', text: voiceTestFailure(r.reason) });
        reload('diag');
      },
      (e: unknown) => setTest({ state: 'bad', text: e instanceof AgentdCallError && e.code === 'no_tts' ? i18next.t('settingsGroups:voiceTest.ttsOff') : failure(e).text }),
    );
  }, [reload]);
  useEffect(() => {
    if (testDue && live && hasVoice && base?.state === 'ready') runTest();
  }, [testDue, live, hasVoice, base, runTest]);

  return { base: on ? base : null, download, cancel, test, runTest };
}
