import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { usePlugins } from '../../../shell/plugins';
import { Btn, Field, Switch } from '../../../ui';
import { StatusLamp } from '../../../ui/game';
import { failure, readMocap, readMotion, saveMocap, saveMotion, testMocap, testModels, testMotion, type MocapHealth, type MocapSource, type MotionSource } from '../api';
import { useSettings } from '../ctx';
import { modelTestText } from '../fields';
import { Masked } from '../kit';
import { SetRow } from '../SetRow';
import { ApiKeyControl, keyNote } from './ApiKey';

/** POST /motion/test `reason` → what the test row says. */
const MOTION_FAIL = ['no_service', 'ensure_failed', 'unsupported_motion_format', 'invalid_motion_skeleton', 'invalid_motion_format', 'retarget_failed'] as const;

function motionTestFailure(reason: string | undefined): string {
  const status = /^http_(\d+)$/.exec(reason ?? '')?.[1];
  if (reason === 'http_401') return i18next.t('settingsGroups:shared.testFail.badToken');
  if (reason === 'http_503') return i18next.t('settingsGroups:secrets.motionFail.busy');
  if (status) return i18next.t('settingsGroups:shared.testFail.httpStatus', { status });
  if (reason === 'unreachable' || reason === 'timeout') return i18next.t(`settingsGroups:shared.testFail.${reason}`);
  const known = MOTION_FAIL.find((r) => r === reason);
  return known ? i18next.t(`settingsGroups:secrets.motionFail.${known}`) : i18next.t('settingsGroups:shared.testFail.other');
}

/** The motion service card's token (GET/PUT /motion/settings), sent once and never read back; it waits while the card has a draft.
 *  The test may try the token on screen. */
export function MotionTokenRow({ pending, configured = true }: { pending: boolean; configured?: boolean }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, agentdOff } = useSettings();
  const motionOn = usePlugins().motion_generation;
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [savingBackend, setSavingBackend] = useState(false);
  const [savingAmbient, setSavingAmbient] = useState(false);
  const [src, setSrc] = useState<MotionSource | null>(null);
  const [token, setToken] = useState('');
  useEffect(() => {
    if (!motionOn) {
      setSrc(null);
      return;
    }
    let live = true;
    readMotion().then(
      (r) => live && setSrc(r),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [agentdOff, motionOn]);
  const save = (body: { token: string }, done: string, failed: (error: string) => string) =>
    src &&
    void saveMotion({ backend: src.backend, ...body }).then(
      (r) => {
        setSrc(r);
        setToken('');
        model.notify({ message: done, severity: 'success' });
      },
      (e) => model.notify({ message: failed(failure(e).text), severity: 'danger', persistent: true }),
    );
  const toggleBackend = (on: boolean) => {
    if (!src) return;
    setSavingBackend(true);
    void saveMotion({ backend: on ? 'generated' : 'game' })
      .then(
        (r) => {
          setSrc(r);
          model.notify({ message: on ? t('secrets.motionOn') : t('secrets.motionOff'), severity: 'success' });
        },
        (e) => model.notify({ message: t('secrets.motionSaveFailed', { error: failure(e).text }), severity: 'danger', persistent: true }),
      )
      .finally(() => setSavingBackend(false));
  };
  const toggleAmbient = (on: boolean) => {
    if (!src) return;
    setSavingAmbient(true);
    void saveMotion({ backend: src.backend, ambient: on })
      .then(
        (r) => {
          setSrc(r);
          model.notify({ message: on ? t('secrets.ambientOn') : t('secrets.ambientOff'), severity: 'success' });
        },
        (e) => model.notify({ message: t('secrets.motionSaveFailed', { error: failure(e).text }), severity: 'danger', persistent: true }),
      )
      .finally(() => setSavingAmbient(false));
  };
  const runTest = async () => {
    setTesting(true);
    const typed = token.trim();
    try {
      const r = await testMotion(typed ? { token: typed } : {});
      setTest({ ok: r.ok, text: r.ok ? [t('secrets.motionPassed', { ms: String(r.total_ms) }), r.model, r.device].filter(Boolean).join(' │ ') : motionTestFailure(r.reason) });
    } catch (e) {
      setTest({ ok: false, text: failure(e).text });
    } finally {
      setTesting(false);
    }
  };
  const off = agentdOff || src == null;
  const backendReason = !motionOn
    ? t('secrets.needPlugin')
    : pending
      ? t('shared.pendingApply')
      : !configured
        ? t('secrets.needService')
        : off
          ? t('shared.notReadBackend')
          : undefined;
  const backendDesc = !motionOn
    ? t('secrets.needPlugin')
    : !configured
      ? t('secrets.needService')
      : src == null
        ? t('shared.notReadBackend')
        : src.backend === 'generated'
          ? t('secrets.backendOn')
          : t('secrets.backendOff');
  const ambientReason = backendReason ?? (src?.backend !== 'generated' ? t('secrets.ambientNeedRealtime') : undefined);
  const ambientDesc = !motionOn
    ? t('secrets.needPlugin')
    : !configured
      ? t('secrets.needService')
      : src == null
        ? t('shared.notReadBackend')
        : src.backend !== 'generated'
          ? t('secrets.ambientNeedRealtime')
          : t('secrets.ambientDesc');
  return (
    <>
      <SetRow
        id="motionBackend"
        title={t('secrets.realtime')}
        desc={backendDesc}
        info={t('secrets.realtimeInfo')}
        control={
          <Switch
            label={t('secrets.realtime')}
            checked={src?.backend === 'generated'}
            disabled={off || !configured || pending || savingBackend}
            disabledReason={backendReason}
            onChange={toggleBackend}
          />
        }
      />
      <SetRow
        id="motionAmbient"
        title={t('secrets.ambient')}
        desc={ambientDesc}
        info={t('secrets.ambientInfo')}
        control={
          <Switch
            label={t('secrets.ambient')}
            checked={src?.backend === 'generated' && src.ambient}
            disabled={ambientReason !== undefined || savingAmbient}
            disabledReason={ambientReason}
            onChange={toggleAmbient}
          />
        }
      />
      <SetRow
        id="motionToken"
        title={t('shared.token')}
        desc={src == null ? t('shared.notReadBackend') : t('secrets.tokenStored')}
        info={t('secrets.motionTokenInfo')}
        control={
          <>
            {src?.token_set && !token ? <Masked>{t('common:status.saved')}</Masked> : <Field type="password" label={t('secrets.motionTokenLabel')} placeholder={t('shared.pasteToken')} value={token} disabled={off} onChange={setToken} />}
            {src?.token_set && !token ? (
              <Btn disabled={off || pending} disabledReason={pending ? t('shared.pendingApply') : undefined} onClick={() => save({ token: '' }, t('secrets.motionTokenDeleted'), (error) => t('shared.tokenDeleteFailed', { error }))}>
                {t('common:actions.remove')}
              </Btn>
            ) : (
              <Btn disabled={off || !token.trim() || pending} disabledReason={pending ? t('shared.pendingApply') : undefined} onClick={() => save({ token: token.trim() }, t('shared.tokenSaved'), (error) => t('shared.tokenSaveFailed', { error }))}>
                {t('common:actions.save')}
              </Btn>
            )}
          </>
        }
      />
      <SetRow
        id="svc_motion_test"
        title={t('shared.testConnection')}
        desc={pending ? t('shared.pendingTest') : undefined}
        control={
          <>
            {test && <StatusLamp size="sm" state={test.ok ? 'ok' : 'broken'} label={test.text} />}
            <Btn loading={testing} disabled={off || !configured || pending} disabledReason={backendReason} onClick={() => void runTest()}>{t('shared.testConnection')}</Btn>
          </>
        }
      />
    </>
  );
}

/** The mocap service card's token (`GET`/`PUT /mocap/settings`) and connection test (`GET /mocap/health`). */
export function MocapTokenRow({ pending }: { pending: boolean }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro, agentdOff } = useSettings();
  const mocapOn = usePlugins().motion_capture;
  const [src, setSrc] = useState<MocapSource | null>(null);
  const [token, setToken] = useState('');
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    if (!mocapOn) {
      setSrc(null);
      return;
    }
    let live = true;
    readMocap().then(
      (r) => live && setSrc(r),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [agentdOff, mocapOn]);

  const save = (body: { token: string }, done: string, failed: (error: string) => string) =>
    src &&
    void saveMocap({ engine: src.engine, ...body }).then(
      (r) => {
        setSrc(r);
        setToken('');
        model.notify({ message: done, severity: 'success' });
      },
      (e) => model.notify({ message: failed(failure(e).text), severity: 'danger', persistent: true }),
    );

  const runTest = async () => {
    setTesting(true);
    try {
      const r: MocapHealth = await testMocap();
      const detail = r.service_backend ? `${r.service_backend}${r.device ? ` (${r.device})` : ''}` : '';
      setTest({ ok: r.ok, text: r.ok ? (detail ? t('shared.connectedDetail', { detail }) : t('shared.connected')) : t('shared.notConnected', { error: r.reason ?? t('shared.unknownReason') }) });
    } catch (e) {
      setTest({ ok: false, text: t('shared.notConnected', { error: failure(e).text }) });
    }
    setTesting(false);
  };

  const off = agentdOff || src == null;
  return (
    <>
      <SetRow
        id="mocapToken"
        title={t('shared.token')}
        desc={src == null ? t('shared.notReadBackend') : t('secrets.mocapTokenStored')}
        control={
          <>
            {src?.token_set && !token ? <Masked>{t('common:status.saved')}</Masked> : <Field type="password" label={t('secrets.mocapTokenLabel')} placeholder={t('shared.pasteToken')} value={token} disabled={off} onChange={setToken} />}
            {src?.token_set && !token ? (
              <Btn disabled={off || pending} disabledReason={pending ? t('shared.pendingApply') : undefined} onClick={() => save({ token: '' }, t('secrets.mocapTokenDeleted'), (error) => t('shared.tokenDeleteFailed', { error }))}>
                {t('common:actions.remove')}
              </Btn>
            ) : (
              <Btn disabled={off || !token.trim() || pending} disabledReason={pending ? t('shared.pendingApply') : undefined} onClick={() => save({ token: token.trim() }, t('shared.tokenSaved'), (error) => t('shared.tokenSaveFailed', { error }))}>
                {t('common:actions.save')}
              </Btn>
            )}
          </>
        }
      />
      <SetRow
        id="svc_mocap_test"
        title={t('shared.testConnection')}
        desc={pending ? t('shared.pendingTest') : undefined}
        control={
          <>
            {test && <StatusLamp size="sm" state={test.ok ? 'ok' : 'broken'} label={test.text} />}
            <Btn loading={testing} disabled={ro || agentdOff || !mocapOn || pending} disabledReason={!mocapOn ? t('secrets.mocapOff') : t('shared.pendingApply')} onClick={() => void runTest()}>
              {t('shared.test')}
            </Btn>
          </>
        }
      />
    </>
  );
}

/** The compatible API card's key (agentd's `compatible` connection) and a test, which runs Pi's own connection: only while Pi uses it. */
export function LlmSecretRows({ pending }: { pending: boolean }) {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, agentdOff, models } = useSettings();
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const inUse = model.vals.kernel === 'pi' && models?.provider === 'compatible';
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
  return (
    <>
      <SetRow
        id="svc_llm_key"
        title="API Key"
        desc={keyNote(models?.backends.compatible?.has_key === true)}
        control={<ApiKeyControl provider="compatible" label={t('secrets.llmKeyLabel')} pending={pending} />}
      />
      <SetRow
        id="svc_llm_test"
        title={t('shared.testConnection')}
        desc={inUse ? (pending ? t('shared.pendingTest') : undefined) : t('secrets.llmNeedPi')}
        control={
          <>
            {test && <StatusLamp size="sm" state={test.ok ? 'ok' : 'broken'} label={test.text} />}
            <Btn loading={testing} disabled={ro || agentdOff || !inUse || pending} disabledReason={inUse ? t('shared.pendingApply') : t('secrets.llmNotUsed')} onClick={() => void runTest()}>
              {t('shared.test')}
            </Btn>
          </>
        }
      />
    </>
  );
}
