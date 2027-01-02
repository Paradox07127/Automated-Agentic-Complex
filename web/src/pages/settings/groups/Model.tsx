import { useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { formatTokens, parseTokens } from '../../../domain';
import i18next from '../../../i18n';
import { runtimeErrorOr } from '../../../domain/runtimeError';
import { Btn, Field, NumberField, RadioDot } from '../../../ui';
import { failure, readCatalog } from '../api';
import { cleanApiUrl, cleanModelId, pasteCleaned } from '../cleanInput';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { COMPATIBLE_THINKING, listsOwnModels, modelCaps, SVC, thinkOptions, type Opt } from '../fields';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import type { ModelProvider, WireCatalog } from '../wire';
import { ApiKeyControl, keyNote, providerRelay } from './ApiKey';
import engine from './Engine.module.css';
import { EngineLogo, hasLogo } from './EngineLogo';
import { ChatgptRow } from './ModelChatgpt';
import { OwnModelRows } from './OwnModel';
import { TestRow } from './SpeakService';
import { useModelTest } from './useModelTest';

const PI = 'pi:';
const ORDER = ['chatgpt', 'anthropic', 'openai', 'deepseek', 'xai'];
/** Providers offered before 更多. */
const SHOWN = 9;

/** The key of the saved provider and, where it has one of its own, its API address: the address goes with the key, by one 保存.
 *  relay: the address shows, without developer mode too, only while it is not the service's own. */
export function ApiAccount({ svc, disabled, relay }: { svc: ModelProvider; disabled?: boolean; relay?: boolean }) {
  const { model, ro, agentdOff, models } = useSettings();
  const qc = useQueryClient();
  const [typed, setTyped] = useState<string | null>(null);
  const url = relay ? (models?.backends[svc]?.base_url ?? '') : String(model.value('apiBase') ?? '');
  const cleanedUrl = typed !== null ? cleanApiUrl(typed, svc) : null;
  const moved = cleanedUrl !== null && cleanedUrl !== url;
  return (
    <>
      {(relay ? providerRelay(models, svc) !== null : svc === 'anthropic' || svc === 'openai') && (
        <SetRow
          id={relay ? 'acctAddress' : 'apiBase'}
          title={labelOf('apiBase')}
          desc={i18next.t('settings:rowDesc.apiBase')}
          control={
            <Field
              label={labelOf('apiBase')}
              size="inline"
              placeholder="https://…"
              value={typed ?? url}
              disabled={ro || agentdOff || !models}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              onPaste={(e) => pasteCleaned(e, typed ?? url, (v) => cleanApiUrl(v, svc), setTyped)}
              onChange={setTyped}
            />
          }
        />
      )}
      <SetRow
        id="apikey"
        title={labelOf('apikey')}
        desc={keyNote(models, svc)}
        descTone={!models?.backends[svc]?.has_key ? 'attention' : undefined}
        control={
          <ApiKeyControl
            provider={svc}
            disabled={disabled || (relay && !models)}
            address={moved ? cleanedUrl : undefined}
            onSaved={(r, removed) => {
              if (!removed) setTyped(null);
              qc.setQueryData(['settings', 'models'], r);
            }}
          />
        }
      />
    </>
  );
}

/** 测试连接 of the engine in use. */
export function ModelTestRow() {
  const { t } = useTranslation('settingsGroups');
  const { ro, agentdOff } = useSettings();
  const { test, testing, runTest } = useModelTest();
  return (
    <TestRow id="mtest" title={labelOf('mtest')} desc={i18next.t('settings:rowDesc.mtest')} testing={testing} test={test}>
      <Btn size="sm" loading={testing} disabled={ro} disabledReason={agentdOff ? t('shared.agentdOff') : t('shared.cantOperate')} onClick={() => void runTest()}>
        {t('shared.test')}
      </Btn>
    </TestRow>
  );
}

export function PiSections({ background }: { background?: ReactNode }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro, agentdOff, models } = useSettings();
  const c = useControls();
  const [catalog, setCatalog] = useState<WireCatalog | null>(null);
  const [providers, setProviders] = useState<WireCatalog['providers']>([]);
  const [piFileError, setPiFileError] = useState<string | null>(null);
  const [catalogFailed, setCatalogFailed] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const [all, setAll] = useState(false);
  const svc = String(model.value('svc') ?? models?.provider ?? 'chatgpt') as ModelProvider;
  const cfg = models?.backends[svc];
  const picked = catalog?.models.find((m) => m.id === String(model.value('chatModel') ?? ''));
  const levels = svc === 'compatible' ? (model.value('reasoning') === true ? COMPATIBLE_THINKING : null) : picked?.reasoning ? picked.thinking_levels : null;
  const piProvider = String(model.value('piProvider') ?? '');

  const took = (r: WireCatalog) => {
    setCatalog(r);
    if (r.providers.length) setProviders(r.providers.filter((p) => !SVC.some((o) => o.value === p.id)));
    setPiFileError(r.user_models_error ?? null);
  };
  // Bumped as the list is cleared for another service: a 刷新列表 still out then answers for the one before.
  const listFor = useRef(0);
  const fetchCatalog = () => {
    const asked = listFor.current;
    setFetching(true);
    void readCatalog(true).then((r) => {
      if (asked !== listFor.current) return;
      took(r);
      model.notify({ message: t('shared.modelsFetched', { count: r.models.length }) });
    }, (e: unknown) => asked === listFor.current && model.notify({ message: t('shared.modelsFetchFailed', { error: failure(e).text }), severity: 'danger' })).finally(() => setFetching(false));
  };
  // A compatible API's list would start its service, so it waits for 刷新列表.
  const gpt = models?.chatgpt;
  const gptSignedIn = !!gpt?.profiles.some((p) => p.id === gpt.active && p.connected);
  const signedIn = svc === 'chatgpt' && gptSignedIn;
  const auto = !listsOwnModels(svc) || signedIn;
  useEffect(() => {
    listFor.current += 1;
    setCatalog(null);
    setCatalogFailed(null);
    if (!auto) return;
    let live = true;
    readCatalog().then(
      (r) => live && took(r),
      (e: unknown) => live && setCatalogFailed(failure(e).reason),
    );
    return () => {
      live = false;
    };
  }, [auto, svc, cfg?.pi_provider, gpt?.active]);

  const known = providers.some((p) => p.id === piProvider);
  const svcOpts: Array<Opt & { userKey?: boolean }> = [
    ...ORDER.flatMap((v) => SVC.filter((o) => o.value === v)),
    ...providers.map((p) => ({ value: PI + p.id, label: p.name, ...(p.user_key && { userKey: true }) })),
    ...(svc === 'pi_catalog' && piProvider && !known ? [{ value: PI + piProvider, label: piProvider }] : []),
    ...SVC.filter((o) => o.value === 'compatible'),
  ];
  const svcValue = svc === 'pi_catalog' && piProvider ? PI + piProvider : svc;
  const pickSvc = (v: string) => {
    if (v === svcValue) return;
    // agentd takes no key only for the compatible API.
    const acct = v !== 'compatible' && model.value('acct') === 'local_no_auth' && { acct: 'api_key' };
    if (!v.startsWith(PI)) model.set('svc', v, { ...acct });
    // agentd drops the model of the catalog's provider before.
    else if (svc === 'pi_catalog') model.set('piProvider', v.slice(PI.length), { chatModel: '' });
    else model.set('svc', 'pi_catalog', { piProvider: v.slice(PI.length), ...acct });
  };

  const off = ro || agentdOff;
  // Whether a catalog provider other than the saved one has a key is unknown.
  const connected = (o: (typeof svcOpts)[number]) =>
    o.value === 'chatgpt' ? !!gpt?.profiles.some((p) => p.connected) : o.userKey || (o.value.startsWith(PI) ? o.value === svcValue && models?.backends.pi_catalog?.has_key : models?.backends[o.value as ModelProvider]?.has_key) === true;
  const wordOf = (o: (typeof svcOpts)[number]) =>
    [
      o.value === 'chatgpt' ? t(connected(o) ? 'shared.signedIn' : 'engine.provider.notConnected') : o.userKey ? t('engine.provider.userKey') : connected(o) ? t('engine.provider.keySaved') : o.value !== 'compatible' && t('engine.provider.noKey'),
      o.value === 'chatgpt' ? t('engine.pay.plan') : ORDER.includes(o.value) && t('engine.pay.use'),
    ].filter(Boolean).join(' │ ');
  const rows = svcOpts.filter((o) => o.value === svcValue || connected(o));
  const rest = svcOpts.filter((o) => !rows.includes(o));
  // Providers with a mark first; 兼容 API stays in sight.
  const offered = all ? rest : [...rest.filter((o) => o.value !== 'compatible' && hasLogo(o.value.replace(PI, ''))).slice(0, SHOWN - 1), ...rest.filter((o) => o.value === 'compatible')];
  const more = rest.length - offered.length;

  return (
    <>
      <SetSection title={t('engine.providers', { name: 'Pi' })}>
        {models && (
          <div id="set-svc" data-row="svc" data-nav-target="set-svc" role="radiogroup" aria-label={labelOf('svc')}>
            {rows.map((o) => (
              <Fragment key={o.value}>
                <SetRow
                  id={`svc-${o.value.replace(PI, '')}`}
                  title={o.label}
                  lead={<EngineLogo id={o.value.replace(PI, '')} name={o.label} />}
                  control={
                    <>
                      <span className={engine.word}>{wordOf(o)}</span>
                      <RadioDot checked={o.value === svcValue} label={o.label} disabled={off} onSelect={() => pickSvc(o.value)} />
                    </>
                  }
                />
                {o.value === svcValue && (
                  <div className={engine.own}>
                    {svc === 'compatible' ? <OwnModelRows /> : svc === 'chatgpt' ? <ChatgptRow /> : <ApiAccount key={svcValue} svc={svc} disabled={svc === 'pi_catalog' && !piProvider} />}
                  </div>
                )}
              </Fragment>
            ))}
          </div>
        )}
        <SetRow id="svcMore" title={t('engine.addProvider')} desc={piFileError ? runtimeErrorOr(piFileError).label : i18next.t('settings:rowDesc.svc')} descTone={piFileError ? 'attention' : undefined} tall control={models ? null : c.unread(labelOf('svc'))}>
          {models && (
            <div className={engine.chips}>
              {offered.map((o) => (
                <button key={o.value} type="button" className={engine.chip} aria-disabled={off || undefined} onClick={() => !off && pickSvc(o.value)}>
                  <EngineLogo id={o.value.replace(PI, '')} name={o.label} />
                  <span>{o.label}</span>
                </button>
              ))}
              {more > 0 && (
                <button type="button" className={engine.chip} onClick={() => setAll(true)}>
                  <span>{t('engine.moreProviders', { n: more })}</span>
                </button>
              )}
            </div>
          )}
        </SetRow>
      </SetSection>

      <SetSection title={t('engine.model')}>
        <SetRow
          id="chatModel"
          title={labelOf('chatModel')}
          desc={picked ? modelCaps(picked) || i18next.t('settings:rowDesc.chatModel') : !catalog && catalogFailed ? t('shared.modelsFetchFailed', { error: catalogFailed }) : i18next.t('settings:rowDesc.chatModel')}
          control={
            <>
              {catalog?.models.length ? c.select('chatModel', catalog.models.map((m) => ({ value: m.id, label: m.name || m.id })), false, t('shared.defaultModel')) : c.text('chatModel', t('shared.defaultModel'), t('shared.modelId'), undefined, cleanModelId)}
              <Btn size="sm" loading={fetching} disabled={ro} disabledReason={agentdOff ? t('shared.agentdOff') : t('shared.cantOperate')} onClick={fetchCatalog}>
                {t('shared.refreshList')}
              </Btn>
            </>
          }
        />
        {(levels || svc !== 'compatible' && !!model.value('chatModel')) && (
          <SetRow id="think" title={labelOf('think')} desc={catalog && !levels ? t('model.noThinking') : i18next.t('settings:rowDesc.think')} keepDesc={!!catalog && !levels} info={t('model.thinkInfo')} control={c.select('think', thinkOptions(levels ?? [String(model.value('think') ?? '')].filter(Boolean)), !levels)} />
        )}
        <ModelTestRow />
        {svc === 'compatible' && (
          <>
            <SetRow
              id="ctxWindow"
              title={labelOf('ctxWindow')}
              desc={i18next.t('settings:rowDesc.ctxWindow')}
              control={
                <NumberField label={labelOf('ctxWindow')} value={Number(model.value('ctxWindow') ?? 128000)} min={16384} max={10_000_000} step={4096} int format={formatTokens} parse={parseTokens} snap freeInput disabled={ro || agentdOff} disabledReason={agentdOff ? t('shared.agentdOff') : t('shared.cantOperate')} onChange={(n) => n != null && model.set('ctxWindow', n)} />
              }
            />
            <SetRow id="images" title={labelOf('images')} desc={i18next.t('settings:rowDesc.images')} control={c.toggle('images', labelOf('images'))} />
            <SetRow id="reasoning" title={labelOf('reasoning')} desc={i18next.t('settings:rowDesc.reasoning')} control={c.toggle('reasoning', labelOf('reasoning'))} />
          </>
        )}
        {background}
      </SetSection>
    </>
  );
}
