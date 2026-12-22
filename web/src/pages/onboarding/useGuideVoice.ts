import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AgentdCallError, activateVoiceModel, cancelVoiceBase, cancelVoiceModel, downloadVoiceModel, readVoiceBase, readVoiceModels, retryVoiceBase, testVoice,
} from '../../bridge/agentd';
import type { WireVoiceBase, WireVoiceModel } from '../../domain/wire';
import i18next from '../../i18n';
import { useDemo } from '../../shell/demo';
import { failure } from '../settings/api';
import { breezeBase, defaultModel, writeFailure } from '../settings/groups/breezeLibrary';
import { voiceTestFailure } from '../settings/groups/SpeakService';
import { demoVoiceBase } from './demo';
import { backendReachable } from './useGuideBackend';
import type { GuideSettings } from './useGuideSettings';

const POLL_MS = 1000;
const MISS_WAIT_MS = 30_000;

export interface GuideVoice {
  /** The built-in engine's base model, under Breeze its current model; null while another provider speaks. */
  base: WireVoiceBase | null;
  busy: 'download' | 'cancel' | null;
  download: () => void;
  cancel: () => void;
  test: { state: 'idle' | 'testing' | 'ok' | 'bad'; text: string };
  runTest: () => void;
}

const IDLE: GuideVoice['test'] = { state: 'idle', text: '' };

/** The base model's download (Breeze's default model under Breeze, where /voice/base answers 404) and the voice test, kept over the guide's steps. A download the user asked for goes on after a restart of
 *  agentd (the first character, a kernel switch), and once it is there the voice is tested as soon as a character has one. */
export function useGuideVoice(g: GuideSettings, on: boolean, hasVoice: boolean, who: string | null): GuideVoice {
  const { demo } = useDemo();
  const preview = !window.agenticComplex;
  const { reload, diag } = g.ctx;
  const { notify } = g.ctx.model;
  const live = on && backendReachable(g.backendStatus);
  const [base, setBase] = useState<WireVoiceBase | null>(null);
  const baseNow = useRef(base);
  baseNow.current = base;
  const misses = useRef(0);
  const [busy, setBusy] = useState<'download' | 'cancel' | null>(null);
  // A test speaks in the voice of the character it ran for.
  const [tested, setTested] = useState<{ who: string | null; test: GuideVoice['test'] }>({ who, test: IDLE });
  const test = tested.who === who ? tested.test : IDLE;
  const wanted = useRef(false);
  const inFlight = useRef(false);
  const [testDue, setTestDue] = useState(false);
  const breeze = g.ctx.model.value('voiceProvider') === 'breeze_cpp';
  /** Breeze's default model, the one the guide downloads, or puts to use when it is downloaded. */
  const fallback = useRef<WireVoiceModel | null>(null);

  const readBase = useCallback(
    (): Promise<WireVoiceBase | null> =>
      breeze
        ? readVoiceModels().then((m) => {
          fallback.current = defaultModel(m) ?? null;
          return breezeBase(m);
        })
        // agentd answers under any engine; the guide offers the base only to the engine that runs from it.
        : readVoiceBase().then((b) => (b.in_use ? b : null)),
    [breeze],
  );
  const read = useCallback(
    () =>
      readBase().then(
        (b) => {
          misses.current = 0;
          setBase(preview ? demoVoiceBase(demo, b) : b);
        },
        (e: unknown) => {
          if (preview) return setBase(demoVoiceBase(demo, null));
          const was = baseNow.current;
          // The download goes on while its progress cannot be read: keep its row, and a new object reads again.
          if (was?.state !== 'downloading' && was?.state !== 'verifying') return;
          setBase({ ...was });
          misses.current += 1;
          if (misses.current === 3) notify({ message: i18next.t('onboarding:voice.readFailed', { reason: failure(e).text }), severity: 'warning' });
        },
      ),
    [readBase, preview, demo, notify],
  );
  const download = useCallback(() => {
    if (inFlight.current) return;
    inFlight.current = true;
    wanted.current = true;
    setBusy('download');
    const d = fallback.current;
    const start = breeze ? (d?.installed ? activateVoiceModel(d.id) : downloadVoiceModel(d?.id ?? '')).then(breezeBase) : retryVoiceBase();
    void start
      .then((b) => {
        // A download that started nothing would be asked for again at once.
        if (b.state === 'absent') wanted.current = false;
        setBase(b);
      }, (e: unknown) => {
        wanted.current = false;
        const reason = breeze ? writeFailure(e) : failure(e).text;
        notify({ message: breeze ? i18next.t('onboarding:voice.breezeDownloadFailed', { reason }) : i18next.t('onboarding:voice.downloadFailed', { reason }), severity: 'danger', persistent: true });
      })
      .finally(() => {
        inFlight.current = false;
        setBusy((b) => (b === 'download' ? null : b));
      });
  }, [breeze, notify]);
  const cancel = useCallback(() => {
    wanted.current = false;
    setBusy('cancel');
    void (breeze ? cancelVoiceModel().then(breezeBase) : cancelVoiceBase())
      .then(
        (next) => {
          setBase(next);
          notify({ message: i18next.t('onboarding:voice.downloadCanceled') });
        },
        (e: unknown) => notify({ message: i18next.t('onboarding:voice.cancelFailed', { reason: failure(e).text }), severity: 'danger', persistent: true }),
      )
      .finally(() => setBusy((b) => (b === 'cancel' ? null : b)));
  }, [breeze, notify]);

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
    // Past the notice a failing read waits twice as long each time.
    const wait = misses.current > 3 ? Math.min(POLL_MS * 2 ** (misses.current - 3), MISS_WAIT_MS) : POLL_MS;
    const t = window.setTimeout(() => void read(), wait);
    return () => window.clearTimeout(t);
  }, [live, base, preview, download, read, reload]);

  const runTest = useCallback(() => {
    const setTest = (t: GuideVoice['test']) => setTested({ who, test: t });
    setTestDue(false);
    setTest({ state: 'testing', text: '' });
    testVoice({}).then(
      (r) => {
        setTest(r.ok ? { state: 'ok', text: i18next.t('onboarding:voice.testOk', { seconds: ((r.total_ms ?? 0) / 1000).toFixed(1) }) } : { state: 'bad', text: voiceTestFailure(r.reason) });
        reload('diag');
      },
      (e: unknown) => setTest({ state: 'bad', text: e instanceof AgentdCallError && e.code === 'no_tts' ? i18next.t('settingsGroups:voiceTest.ttsOff') : failure(e).text }),
    );
  }, [reload, who]);
  useEffect(() => {
    if (testDue && live && hasVoice && base?.state === 'ready') runTest();
  }, [testDue, live, hasVoice, base, runTest]);

  return { base: on ? base : null, busy, download, cancel, test, runTest };
}
