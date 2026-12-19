import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { usePlugins } from '../../../shell/plugins';
import { Btn, Field, StatusTag, Switch } from '../../../ui';
import { failure, readMocap, readMotion, saveMocap, saveMotion, testMocap, testMotion, type MocapHealth, type MocapSource, type MotionSource } from '../api';
import { useSettings } from '../ctx';
import { Masked } from '../kit';
import { SetRow } from '../SetRow';
import { ApiKeyControl, keyNote } from './ApiKey';
import { useModelTest } from './useModelTest';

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

/** A service card's token row: 已保存 with 移除, or a field with 保存; both wait while the card has a draft. */
function TokenRow({ id, desc, info, label, deleted, saved, token, setToken, off, pending, saving, save }: {
  id: string;
  desc: string;
  info?: string;
  label: string;
  deleted: string;
  saved: boolean;
  token: string;
  setToken: (v: string) => void;
  off: boolean;
  pending: boolean;
  saving: boolean;
  save: (body: { token: string }, done: string, failed: (error: string) => string) => unknown;
}) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  return (
    <SetRow
      id={id}
      title={t('shared.token')}
      desc={desc}
      info={info}
      control={
        <>
          {saved && !token ? <Masked>{t('common:status.saved')}</Masked> : <Field type="password" label={label} placeholder={t('shared.pasteToken')} value={token} disabled={off || saving} onChange={setToken} />}
          {saved && !token ? (
            <Btn loading={saving} disabled={off || pending} disabledReason={pending ? t('shared.pendingApply') : undefined} onClick={() => save({ token: '' }, deleted, (error) => t('shared.tokenDeleteFailed', { error }))}>
              {t('common:actions.remove')}
            </Btn>
          ) : (
            <Btn loading={saving} disabled={off || !token.trim() || pending} disabledReason={pending ? t('shared.pendingApply') : undefined} onClick={() => save({ token: token.trim() }, t('shared.tokenSaved'), (error) => t('shared.tokenSaveFailed', { error }))}>
              {t('common:actions.save')}
            </Btn>
          )}
        </>
      }
    />
  );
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
  const [savingToken, setSavingToken] = useState(false);
  const [src, setSrc] = useState<MotionSource | null>(null);
  const [token, setToken] = useState('');
  useEffect(() => setTest(null), [src?.token_set]);
  useEffect(() => {
    if (!motionOn) {
      setSrc(null);
      return;
    }
    let live = true;
    readMotion().then(
      (r) => live && setSrc(r),
      (e) => console.error('reading service secrets failed', e),
    );
    return () => {
      live = false;
    };
  }, [agentdOff, motionOn]);
  const save = (body: { token: string }, done: string, failed: (error: string) => string) => {
    if (!src) return;
    setSavingToken(true);
    void saveMotion({ backend: src.backend, ...body })
      .then(
        (r) => {
          setSrc(r);
          setToken('');
          model.notify({ message: done, severity: 'success' });
        },
        (e) => model.notify({ message: failed(failure(e).text), severity: 'danger', persistent: true }),
      )
      .finally(() => setSavingToken(false));
  };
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
      <TokenRow
        id="motionToken"
        desc={src == null ? t('shared.notReadBackend') : t('secrets.tokenStored')}
        info={t('secrets.motionTokenInfo')}
        label={t('secrets.motionTokenLabel')}
        deleted={t('secrets.motionTokenDeleted')}
        saved={src?.token_set === true}
        token={token}
        setToken={setToken}
        off={off}
        pending={pending}
        saving={savingToken}
        save={save}
      />
      <SetRow
        id="svc_motion_test"
        title={t('shared.testConnection')}
        desc={pending ? t('shared.pendingTest') : undefined}
        control={
          <>
            {test && <StatusTag state={test.ok ? 'ok' : 'broken'} label={test.text} />}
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
  const [savingToken, setSavingToken] = useState(false);
  useEffect(() => setTest(null), [src?.token_set]);

  useEffect(() => {
    if (!mocapOn) {
      setSrc(null);
      return;
    }
    let live = true;
    readMocap().then(
      (r) => live && setSrc(r),
      (e) => console.error('reading service secrets failed', e),
    );
    return () => {
      live = false;
    };
  }, [agentdOff, mocapOn]);

  const save = (body: { token: string }, done: string, failed: (error: string) => string) => {
    if (!src) return;
    setSavingToken(true);
    void saveMocap({ engine: src.engine, ...body })
      .then(
        (r) => {
          setSrc(r);
          setToken('');
          model.notify({ message: done, severity: 'success' });
        },
        (e) => model.notify({ message: failed(failure(e).text), severity: 'danger', persistent: true }),
      )
      .finally(() => setSavingToken(false));
  };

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
      <TokenRow
        id="mocapToken"
        desc={src == null ? t('shared.notReadBackend') : t('secrets.mocapTokenStored')}
        label={t('secrets.mocapTokenLabel')}
        deleted={t('secrets.mocapTokenDeleted')}
        saved={src?.token_set === true}
        token={token}
        setToken={setToken}
        off={off}
        pending={pending}
        saving={savingToken}
        save={save}
      />
      <SetRow
        id="svc_mocap_test"
        title={t('shared.testConnection')}
        desc={pending ? t('shared.pendingTest') : undefined}
        control={
          <>
            {test && <StatusTag state={test.ok ? 'ok' : 'broken'} label={test.text} />}
            <Btn loading={testing} disabled={ro || agentdOff || !mocapOn || pending} disabledReason={!mocapOn ? t('secrets.mocapOff') : pending ? t('shared.pendingApply') : agentdOff ? t('shared.agentdOff') : t('shared.cantOperate')} onClick={() => void runTest()}>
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
  const { test, testing, runTest } = useModelTest([models?.provider, models?.backends.compatible?.has_key].join('\n'));
  const inUse = model.vals.kernel === 'pi' && models?.provider === 'compatible';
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
            {test && <StatusTag state={test.ok ? 'ok' : 'broken'} label={test.text} />}
            <Btn loading={testing} disabled={ro || agentdOff || !inUse || pending} disabledReason={!inUse ? t('secrets.llmNotUsed') : pending ? t('shared.pendingApply') : agentdOff ? t('shared.agentdOff') : t('shared.cantOperate')} onClick={() => void runTest()}>
              {t('shared.test')}
            </Btn>
          </>
        }
      />
    </>
  );
}
