import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AgentdCallError } from '../../../bridge/agentd';
import i18next from '../../../i18n';
import { usePlugins } from '../../../shell/plugins';
import { Btn, Field, NumberField, StatusTag, Switch } from '../../../ui';
import { failure, readMocap, readMotion, saveMocap, saveMotion, testMocap, testMotion, type MocapSource, type MotionParameter, type MotionSource } from '../api';
import { useSettings } from '../ctx';
import { labelOf } from '../registry';
import { Masked } from '../kit';
import { SetRow } from '../SetRow';
import { ApiKeyControl, keyNote } from './ApiKey';
import { ModelTestNote, ModelTestTag } from './Model';
import styles from './Services.module.css';
import { testFailure, testFailureNote } from './SpeakService';
import { useModelTest } from './useModelTest';
import type { ServiceRecord } from '../../../../../protocol/ui-bridge/shell.mts';

const PARAMETERS = [
  { id: 'motionSteps', key: 'steps', text: 'steps', int: true },
  { id: 'motionTextWeight', key: 'text_weight', text: 'textWeight', int: false },
  { id: 'motionPathWeight', key: 'path_weight', text: 'pathWeight', int: false },
] as const;

const MOTION_FAIL = ['no_service', 'ensure_failed', 'unsupported_motion_format', 'invalid_motion_skeleton', 'invalid_motion_format', 'retarget_failed'] as const;

const motionOwn = (r: string): string | null => {
  if (r === 'http_503') return i18next.t('settingsGroups:secrets.motionFail.busy');
  const known = MOTION_FAIL.find((x) => x === r);
  return known ? i18next.t(`settingsGroups:secrets.motionFail.${known}`) : null;
};

const MOCAP_FAIL = ['no_service', 'ensure_failed', 'weights_missing'] as const;

const mocapOwn = (r: string): string | null => {
  const known = MOCAP_FAIL.find((x) => x === r);
  return known ? i18next.t(`settingsGroups:secrets.mocapFail.${known}`) : null;
};

/** `app`: the built-in service is chosen, so "no service" means its component is not installed; `unpublished`: none can be. */
function mocapTestNote(reason: string | undefined, app: boolean, unpublished: boolean): string | undefined {
  const known = MOCAP_FAIL.find((x) => x === reason);
  if (!known) return testFailureNote(reason);
  return i18next.t(`settingsGroups:secrets.mocapFailNote.${known === 'no_service' && app ? (unpublished ? 'no_service_unpublished' : 'no_service_app') : known}`);
}

type TestResult = { ok: boolean; text: string; note?: string | undefined };

/** 测试连接 of a service; its result, or a reply still out, is dropped when `rev` changes: it tested the token saved before. */
function useServiceTest(rev: string, call: () => Promise<TestResult>, failText: (reason: string) => string) {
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
      const { text, reason } = failure(e);
      return { ok: false, text: failText(reason), note: text.slice(reason.length + 1) };
    });
    if (current.current === rev) setTest(result);
    setTesting(false);
  };
  return { test, testing, runTest };
}

function TestRow({ id, pending, test, children }: { id: string; pending: boolean; test: TestResult | null; children: ReactNode }) {
  const { t } = useTranslation('settingsGroups');
  return (
    <SetRow
      id={id}
      title={t('shared.testConnection')}
      desc={pending ? t('shared.pendingTest') : undefined}
      control={
        <>
          {test && <StatusTag state={test.ok ? 'ok' : 'broken'} label={test.text} />}
          {children}
        </>
      }
    >
      {test?.note && <p className={styles.stateNote}>{test.note}</p>}
    </SetRow>
  );
}

/** A service's secrets read while its plug-in `on` runs, and its token saved through `write` with the rest of `src`. */
function useServiceSecret<S extends { token_set: boolean }>(on: boolean, read: () => Promise<S>, write: (src: S, body: { token: string }) => Promise<S>) {
  const { model, agentdOff } = useSettings();
  const [src, setSrc] = useState<S | null>(null);
  const [token, setToken] = useState('');
  const [savingToken, setSavingToken] = useState(false);
  const [readFailed, setReadFailed] = useState<string | null>(null);
  /** Tokens saved or removed here: `token_set` stays the same when one token replaces another. */
  const [saves, setSaves] = useState(0);
  useEffect(() => {
    if (!on) {
      setSrc(null);
      return;
    }
    let live = true;
    setReadFailed(null);
    read().then(
      (r) => live && setSrc(r),
      (e) =>
        live &&
        setReadFailed(
          // agentd started before the plug-in went on has no such service until it restarts, which reads again.
          e instanceof AgentdCallError && (e.code === 'no_motion' || e.code === 'no_mocap')
            ? i18next.t('settingsGroups:shared.readBackendNoService')
            : i18next.t('settingsGroups:shared.readBackendFailed', { error: failure(e).text }),
        ),
    );
    return () => {
      live = false;
    };
  }, [agentdOff, on]);
  const save = (body: { token: string }, done: string, failed: (error: string) => string) => {
    if (!src) return;
    setSavingToken(true);
    void write(src, body)
      .then(
        (r) => {
          setSrc(r);
          setToken('');
          setSaves((n) => n + 1);
          model.notify({ message: done, severity: 'success' });
        },
        (e) => model.notify({ message: failed(failure(e).text), severity: 'danger', persistent: true }),
      )
      .finally(() => setSavingToken(false));
  };
  const notRead = readFailed ?? i18next.t('settingsGroups:shared.notReadBackend');
  return { src, setSrc, token, setToken, savingToken, save, rev: `${src?.token_set}\n${saves}`, notRead };
}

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

export function MotionTokenRow({ pending, configured }: { pending: boolean; configured: boolean }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, agentdOff } = useSettings();
  const motionOn = usePlugins().motion_generation;
  /** The switch being saved. Every save sends the backend: the others wait, so none sends the old one after it. */
  const [saving, setSaving] = useState<'backend' | 'ambient' | null>(null);
  const [refused, setRefused] = useState<MotionSource['parameters']>({});
  /** The numbers last sent: an earlier save's answer is older than what the fields show. */
  const latest = useRef<MotionSource['parameters']>(null);
  const { src, setSrc, token, setToken, savingToken, save, rev, notRead } = useServiceSecret<MotionSource>(motionOn, readMotion, (s, body) => saveMotion({ backend: s.backend, ...body }));
  const { test, testing, runTest } = useServiceTest(rev, async () => {
    const typed = token.trim();
    const r = await testMotion(typed ? { token: typed } : {});
    return r.ok ? { ok: true, text: [t('secrets.motionPassed', { ms: String(r.total_ms) }), r.model, r.device].filter(Boolean).join(' │ ') } : { ok: false, text: testFailure(r.reason, motionOwn), note: testFailureNote(r.reason, motionOwn) };
  }, (reason) => reason);
  const generated = src?.backend === 'generated';
  // agentd has the ranges only once the service has answered it, which it asks after the switch goes on or a test.
  const awaiting = motionOn && configured && !agentdOff && generated && Object.keys(src.ranges).length === 0;
  useEffect(() => {
    if (!awaiting) return;
    const timer = setInterval(() => void readMotion().then(({ ranges }) => Object.keys(ranges).length > 0 && setSrc((s) => s && { ...s, ranges }), (e) => console.error('reading motion ranges failed', e)), 3000);
    return () => clearInterval(timer);
  }, [awaiting, setSrc]);
  const saveFailed = (e: unknown) => model.notify({ message: t('secrets.motionSaveFailed', { error: failure(e).text }), severity: 'danger', persistent: true });
  const flip = (which: 'backend' | 'ambient', body: Parameters<typeof saveMotion>[0], done: string) => {
    setSaving(which);
    void saveMotion(body)
      .then((r) => {
        setSrc(r);
        model.notify({ message: done, severity: 'success' });
      }, saveFailed)
      .finally(() => setSaving(null));
  };
  const saveParameters = (parameters: MotionSource['parameters'], done: string) => {
    if (!src) return;
    latest.current = parameters;
    setSrc({ ...src, parameters });
    void saveMotion({ backend: src.backend, parameters }).then(
      (r) => {
        if (latest.current === parameters) setSrc(r);
        model.notify({ message: done, severity: 'success' });
      },
      (e) => {
        if (latest.current === parameters) void readMotion().then(setSrc, (err) => console.error('reading motion settings failed', err));
        saveFailed(e);
      },
    );
  };
  const setParameter = (key: MotionParameter, name: string, n: number) => {
    const range = src?.ranges[key];
    if (!src || !range) return;
    const { [key]: _old, ...rest } = refused;
    const out = n < range.min || n > range.max;
    setRefused(out ? { ...rest, [key]: n } : rest);
    if (!out && n !== (src.parameters[key] ?? range.default)) saveParameters({ ...src.parameters, [key]: n }, t('secrets.parameterSaved', { name }));
  };
  const off = agentdOff || src == null;
  const need = !motionOn ? t('secrets.needPlugin') : !configured ? t('secrets.needService') : undefined;
  const backendReason = (motionOn && pending ? t('shared.pendingApply') : need) ?? (off ? notRead : undefined);
  const backendDesc = need ?? (src == null ? notRead : generated ? t('secrets.backendOn') : t('secrets.backendOff'));
  const ambientReason = backendReason ?? (generated ? undefined : t('secrets.ambientNeedRealtime'));
  const ambientDesc = need ?? (src == null ? notRead : generated ? t('secrets.ambientDesc') : t('secrets.ambientNeedRealtime'));
  const parameterReason = (key: MotionParameter) => ambientReason ?? (src?.ranges[key] ? undefined : t('secrets.parameterNeedService'));
  const resetReason = ambientReason ?? (src && Object.keys(src.ranges).length > 0 ? undefined : t('secrets.parameterNeedService'));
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
            checked={generated}
            disabled={off || !configured || pending || saving !== null || savingToken}
            disabledReason={backendReason}
            onChange={(on) => flip('backend', { backend: on ? 'generated' : 'game' }, on ? t('secrets.motionOn') : t('secrets.motionOff'))}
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
            checked={generated && src.ambient}
            disabled={ambientReason !== undefined || saving !== null}
            disabledReason={ambientReason}
            onChange={(ambient) => flip('ambient', { backend: 'generated', ambient }, ambient ? t('secrets.ambientOn') : t('secrets.ambientOff'))}
          />
        }
      />
      {PARAMETERS.map(({ id, key, text, int }) => {
        const range = src?.ranges[key];
        const reason = parameterReason(key);
        const effect = t(`secrets.${text}`);
        const bad = !reason && range && refused[key] !== undefined ? t('secrets.parameterRange', { min: range.min, max: range.max }) : undefined;
        return (
          <SetRow
            key={id}
            id={id}
            title={labelOf(id)}
            desc={reason ?? bad ?? effect}
            descTone={bad ? 'bad' : undefined}
            disabled={reason !== undefined}
            disabledReason={reason}
            info={range && t('secrets.parameterInfo', { effect, min: range.min, max: range.max, default: range.default })}
            control={
              <NumberField
                label={labelOf(id)}
                value={refused[key] ?? src?.parameters[key] ?? range?.default ?? null}
                step={int ? 1 : 0.1}
                int={int}
                format={int ? undefined : (n) => n.toFixed(1)}
                snap
                disabled={reason !== undefined || saving === 'backend'}
                onChange={(n) => n != null && setParameter(key, labelOf(id), n)}
              />
            }
          >
            {bad && <StatusTag state="broken" label={bad} />}
          </SetRow>
        );
      })}
      <SetRow
        id="svc_motion_defaults"
        title={t('secrets.parameters')}
        subtitle={resetReason}
        desc={resetReason ? undefined : t('secrets.parametersDesc')}
        control={
          <Btn
            disabled={resetReason !== undefined || Object.keys(src?.parameters ?? {}).length === 0 || saving === 'backend'}
            disabledReason={resetReason}
            onClick={() => {
              setRefused({});
              saveParameters({}, t('secrets.parametersReset'));
            }}
          >
            {t('common:actions.resetToDefault')}
          </Btn>
        }
      />
      <TokenRow
        id="motionToken"
        desc={src == null ? notRead : t('secrets.tokenStored')}
        info={t('secrets.motionTokenInfo')}
        label={t('secrets.motionTokenLabel')}
        deleted={t('secrets.motionTokenDeleted')}
        saved={src?.token_set === true}
        token={token}
        setToken={setToken}
        off={off || saving === 'backend'}
        pending={pending}
        saving={savingToken}
        save={save}
      />
      <TestRow id="svc_motion_test" pending={pending} test={test}>
        <Btn loading={testing} disabled={off || !configured || pending} disabledReason={backendReason} onClick={() => void runTest()}>{t('shared.testConnection')}</Btn>
      </TestRow>
    </>
  );
}

/** `app`: the app's own service, which has no token; `unpublished`: the component index has no version of it for this computer. */
export function MocapTokenRow({ pending, app, unpublished = false }: { pending: boolean; app: boolean; unpublished?: boolean }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { ro, agentdOff } = useSettings();
  const mocapOn = usePlugins().motion_capture;
  const { src, token, setToken, savingToken, save, rev, notRead } = useServiceSecret<MocapSource>(mocapOn, readMocap, (s, body) => saveMocap({ engine: s.engine, ...body }));
  const { test, testing, runTest } = useServiceTest(rev, async () => {
    const r = await testMocap();
    const detail = r.service_backend ? `${r.service_backend}${r.device ? ` (${r.device})` : ''}` : '';
    return r.ok ? { ok: true, text: detail ? t('shared.connectedDetail', { detail }) : t('shared.connected') } : { ok: false, text: testFailure(r.reason, mocapOwn), note: mocapTestNote(r.reason, app, unpublished) };
  }, (error) => t('shared.notConnected', { error }));
  const off = agentdOff || src == null;
  const typed = !app && token.trim() !== '';
  return (
    <>
      {!app && (
        <TokenRow
          id="mocapToken"
          desc={src == null ? notRead : t('secrets.mocapTokenStored')}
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
      )}
      <TestRow id="svc_mocap_test" pending={pending} test={test}>
        {/* GET /mocap/health tries only the saved token. */}
        <Btn
          loading={testing}
          disabled={ro || agentdOff || !mocapOn || pending || typed}
          disabledReason={!mocapOn ? t('secrets.mocapOff') : pending ? t('shared.pendingApply') : agentdOff ? t('shared.agentdOff') : typed ? t('secrets.mocapSaveFirst') : t('shared.cantOperate')}
          onClick={() => void runTest()}
        >
          {t('shared.test')}
        </Btn>
      </TestRow>
    </>
  );
}

/** The test runs Pi's own connection, so it works only while Pi uses the compatible API. */
export function LlmSecretRows({ pending, record }: { pending: boolean; record: ServiceRecord }) {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, agentdOff, models } = useSettings();
  const inUse = model.vals.kernel === 'pi' && models?.provider === 'compatible';
  // What agentd's --llm-url and --llm-ssh-host hold, the address the key belongs to; neither while the service is off.
  const endpoint = record.mode === 'off' ? '' : `${record.url}\n${record.mode === 'ssh' ? record.ssh_host : ''}`;
  const saved = models?.backends.compatible;
  const [keySaves, setKeySaves] = useState(0);
  const { test, testing, runTest } = useModelTest([models?.provider, saved?.has_key, saved?.model, saved?.base_url, endpoint, keySaves].join('\n'));
  const { llmEndpoint } = model;
  useEffect(() => llmEndpoint(endpoint), [llmEndpoint, endpoint]);
  return (
    <>
      <SetRow
        id="svc_llm_key"
        title="API Key"
        desc={model.llmKeyCleared ? t('secrets.llmKeyCleared') : keyNote(models, 'compatible')}
        control={<ApiKeyControl provider="compatible" label={t('secrets.llmKeyLabel')} pending={pending} onSaved={() => setKeySaves((n) => n + 1)} />}
      />
      <SetRow
        id="svc_llm_test"
        title={t('shared.testConnection')}
        desc={inUse ? (pending ? t('shared.pendingTest') : undefined) : t('secrets.llmNeedPi')}
        control={
          <>
            <ModelTestTag testing={testing} test={test} />
            <Btn loading={testing} disabled={ro || agentdOff || !inUse || pending} disabledReason={!inUse ? t('secrets.llmNotUsed') : pending ? t('shared.pendingApply') : agentdOff ? t('shared.agentdOff') : t('shared.cantOperate')} onClick={() => void runTest()}>
              {t('shared.test')}
            </Btn>
          </>
        }
      >
        <ModelTestNote test={test} />
      </SetRow>
    </>
  );
}
