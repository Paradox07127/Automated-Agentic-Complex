import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { usePlugins } from '../../../shell/plugins';
import { settled } from '../../../shell/toast';
import { Btn, NumberField, StatusTag, Switch } from '../../../ui';
import { failure, readMocap, readMotion, saveMocap, saveMotion, testMocap, testMotion, type MocapSource, type MotionParameter, type MotionSource } from '../api';
import { useSettings } from '../ctx';
import { labelOf } from '../registry';
import { serviceName } from '../servicesDraft';
import { SetRow } from '../SetRow';
import { KeyEditor } from './ApiKey';
import { testFailure, testFailureNote, TestRow } from './SpeakService';
import { useConnectionTest } from './useModelTest';

const PARAMETERS = [
  { id: 'motionSteps', key: 'steps', text: 'steps', int: true },
  { id: 'motionTextWeight', key: 'text_weight', text: 'textWeight', int: false },
  { id: 'motionPathWeight', key: 'path_weight', text: 'pathWeight', int: false },
] as const;

const MOTION_FAIL = ['busy', 'no_service', 'ensure_failed', 'unsupported_motion_format', 'invalid_motion_skeleton', 'invalid_motion_format', 'retarget_failed'] as const;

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

/** A service's secrets read while its plug-in `on` runs, and its token saved through `write`. */
function useServiceSecret<S extends { token_set: boolean; token_elsewhere: boolean }>(on: boolean, read: () => Promise<S>, write: (body: { token: string }) => Promise<S>) {
  const { agentdOff } = useSettings();
  const [src, setSrc] = useState<S | null>(null);
  const [token, setToken] = useState('');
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
      (e) => live && setReadFailed(i18next.t('settingsGroups:shared.readBackendFailed', { error: failure(e).text })),
    );
    return () => {
      live = false;
    };
  }, [agentdOff, on]);
  const save = async (token: string | null) => {
    const r = await write({ token: token ?? '' });
    setSrc((s) => s && { ...s, token_set: r.token_set, token_elsewhere: r.token_elsewhere });
    setSaves((n) => n + 1);
  };
  const notRead = readFailed ?? i18next.t('settingsGroups:shared.notReadBackend');
  return { src, setSrc, token, setToken, save, rev: `${src?.token_set}\n${saves}`, notRead };
}

/** `off`: the service's secrets are not read. The token goes to the saved address, so it waits while the card has a draft. */
function TokenRow({ id, service, desc, info, label, src, setToken, off, pending, save }: {
  id: string;
  service: 'motion' | 'mocap';
  desc: string;
  info?: string;
  label: string;
  src: { token_set: boolean; token_elsewhere: boolean } | null;
  setToken: (v: string) => void;
  off: boolean;
  pending: boolean;
  save: (token: string | null) => Promise<void>;
}) {
  const { t } = useTranslation('settingsGroups');
  return (
    <SetRow
      id={id}
      title={t('shared.token')}
      desc={src?.token_elsewhere ? t('secrets.tokenElsewhere') : desc}
      info={info}
      control={<KeyEditor kind="token" label={label} name={serviceName(service)} saved={src?.token_set === true} elsewhere={src?.token_elsewhere} locked={off || pending} offReason={pending ? t('shared.pendingSave') : t('shared.cantOperate')} removeNote={t('token.removeNote')} onType={setToken} update={save} />}
    />
  );
}

/** `app`: the app's own service, which has no token; `configured`: a service is set up, and under `app` its component installed;
 *  `up`: the service runs or answers, so agentd can ask it for its ranges. */
export function MotionTokenRow({ pending, app, configured, up }: { pending: boolean; app: boolean; configured: boolean; up: boolean }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, agentdOff } = useSettings();
  const motionOn = usePlugins().motion_generation;
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<MotionSource['parameters']>({});
  /** The numbers last sent: an earlier save's answer is older than what the fields show. */
  const latest = useRef<MotionSource['parameters']>(null);
  const { src, setSrc, token, setToken, save, rev, notRead } = useServiceSecret<MotionSource>(motionOn, readMotion, saveMotion);
  const readRanges = () => void readMotion().then(({ ranges }) => setSrc((s) => s && { ...s, ranges }), (e) => console.error('reading motion ranges failed', e));
  const { test, testing, runTest } = useConnectionTest(rev, async () => {
    const typed = token.trim();
    const r = await testMotion(typed ? { token: typed } : {});
    if (r.ok) readRanges();
    return r.ok ? { ok: true, text: [t('secrets.motionPassed', { ms: String(r.total_ms) }), r.model, r.device].filter(Boolean).join(' │ ') } : { ok: false, text: testFailure(r.reason, motionOwn), note: testFailureNote(r.reason, motionOwn) };
  }, (reason) => reason);
  const generated = src?.backend === 'generated';
  const awaiting = up && src !== null && Object.keys(src.ranges).length === 0;
  useEffect(() => {
    if (awaiting) readRanges();
  }, [awaiting]);
  const saveFailed = (row: string) => (e: unknown) => model.notify({ message: t('secrets.motionSaveFailed', { error: failure(e).text }), severity: 'danger', about: [row] });
  const flip = (on: boolean) => {
    const backend = on ? 'generated' : 'game';
    setSaving(true);
    void saveMotion({ backend })
      .then(({ ranges }) => {
        setSrc((s) => s && { ...s, backend, ranges });
        settled(['backend']);
        model.notify({ message: on ? t('secrets.motionOn') : t('secrets.motionOff'), severity: 'success' });
      }, saveFailed('backend'))
      .finally(() => setSaving(false));
  };
  const saveParameters = (parameters: MotionSource['parameters'], done: string) => {
    if (!src) return;
    latest.current = parameters;
    setSrc({ ...src, parameters });
    void saveMotion({ parameters }).then(
      () => {
        settled(['parameters']);
        model.notify({ message: done, severity: 'success' });
      },
      (e) => {
        if (latest.current === parameters) void readMotion().then((r) => setSrc((s) => s && { ...s, parameters: r.parameters }), (err) => console.error('reading motion settings failed', err));
        saveFailed('parameters')(e);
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
  const need = !motionOn ? t('secrets.needPlugin') : !configured ? t(app ? 'secrets.needComponent' : 'secrets.needService') : undefined;
  const backendReason = (motionOn && pending ? t('shared.pendingSave') : need) ?? (off ? notRead : undefined);
  const backendDesc = need ?? (src == null ? notRead : generated ? t('secrets.backendOn') : t('secrets.backendOff'));
  const parameterReason = (key: MotionParameter) => backendReason ?? (src?.ranges[key] ? undefined : t('secrets.parameterNeedService'));
  const resetReason = backendReason ?? (src && Object.keys(src.ranges).length > 0 ? undefined : t('secrets.parameterNeedService'));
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
            disabled={off || !configured || pending || saving}
            disabledReason={backendReason}
            onChange={flip}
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
                disabled={reason !== undefined}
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
            disabled={resetReason !== undefined || Object.keys(src?.parameters ?? {}).length === 0}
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
      {!app && (
        <TokenRow
          id="motionToken"
          service="motion"
          desc={src == null ? notRead : t('secrets.tokenStored')}
          info={t('secrets.motionTokenInfo')}
          label={t('secrets.motionTokenLabel')}
          src={src}
          setToken={setToken}
          off={off}
          pending={pending}
          save={save}
        />
      )}
      <TestRow id="svc_motion_test" desc={pending ? t('shared.pendingTest') : undefined} testing={testing} test={test}>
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
  const { src, token, setToken, save, rev, notRead } = useServiceSecret<MocapSource>(mocapOn, readMocap, saveMocap);
  const { test, testing, runTest } = useConnectionTest(rev, async () => {
    const r = await testMocap();
    return r.ok ? { ok: true, text: r.device ? t('shared.connectedDetail', { detail: r.device }) : t('shared.connected') } : { ok: false, text: testFailure(r.reason, mocapOwn), note: mocapTestNote(r.reason, app, unpublished) };
  }, (error) => t('shared.notConnected', { error }));
  const off = agentdOff || src == null;
  const typed = !app && token.trim() !== '';
  return (
    <>
      {!app && (
        <TokenRow
          id="mocapToken"
          service="mocap"
          desc={src == null ? notRead : t('secrets.mocapTokenStored')}
          label={t('secrets.mocapTokenLabel')}
          src={src}
          setToken={setToken}
          off={off}
          pending={pending}
          save={save}
        />
      )}
      <TestRow id="svc_mocap_test" desc={pending ? t('shared.pendingTest') : undefined} testing={testing} test={test}>
        {/* GET /mocap/health tries only the saved token. */}
        <Btn
          loading={testing}
          disabled={ro || agentdOff || !mocapOn || pending || typed}
          disabledReason={!mocapOn ? t('secrets.mocapOff') : pending ? t('shared.pendingSave') : agentdOff ? t('shared.agentdOff') : typed ? t('secrets.mocapSaveFirst') : t('shared.cantOperate')}
          onClick={() => void runTest()}
        >
          {t('shared.test')}
        </Btn>
      </TestRow>
    </>
  );
}
