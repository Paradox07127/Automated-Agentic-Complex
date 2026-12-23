import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { formatTokens } from '../../../domain';
import i18next from '../../../i18n';
import type { VisualStateKey } from '../../../domain/states';
import { openHelp } from '../../../features/help';
import { Btn, Fold, NumberField, StatusTag } from '../../../ui';
import { failure, readCatalog, readServices } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { COMPATIBLE_THINKING, isLoopback, keyOptions, listsOwnModels, modelCaps, SVC, thinkOptions, type Opt } from '../fields';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import type { ModelProvider, WireCatalog } from '../wire';
import { ApiKeyControl, keyCleared, keyNote } from './ApiKey';
import { StepFold } from './KernelSteps';
import steps from './KernelSteps.module.css';
import groups from '../groups.module.css';
import services from './Services.module.css';
import { ChatgptRow } from './ModelChatgpt';
import { useModelTest } from './useModelTest';

const CONNECTION_DRAFTS = ['apiBase', 'chatModel', 'ctxWindow', 'maxOut', 'images', 'reasoning', 'think'];
const MODEL_DRAFTS = ['svc', 'piProvider', ...CONNECTION_DRAFTS, 'acct', 'kernel', 'provider', 'mainModel'];
/** The compatible API's model options, folded under 更多. */
const MORE = ['ctxWindow', 'maxOut', 'images', 'reasoning'];

/** A Pi catalog provider among the 模型提供方 cards. */
const PI = 'pi:';

/** Tokens below which the character notes and tool descriptions no longer fit, so a local server cuts them off unasked. */
const ENOUGH_WINDOW = 16_384;

/** The 测试连接 result's line on the window the local model's server holds the model with now, in the attention colour while it is too small. */
export function ServedWindow({ n }: { n: number }) {
  const { t } = useTranslation('settingsGroups');
  return (
    <p className={groups.note}>
      {t('model.servedWindow', { n })}
      {n < ENOUGH_WINDOW && <span className={groups.att}> {t('model.servedWindowSmall')}</span>}
    </p>
  );
}

/**
 * 内核 with Pi as the kernel: 账号, a card per provider (Pi's catalog providers folded) with the 兼容 API's service card `llm` under
 * them, its key or ChatGPT account and the runtime's `provider` row; then 模型, Pi's default model and a connection test, the 兼容 API's
 * model options folded, with `routes` under it.
 */
export function PiSections({ provider, routes, llm }: { provider?: ReactNode; routes?: ReactNode; llm?: ReactNode }) {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, agentdOff, models, goRow, item } = useSettings();
  const c = useControls();
  const [listed, setCatalog] = useState<WireCatalog | null>(null);
  const [providers, setProviders] = useState<Opt[]>([]);
  const [catalogFailed, setCatalogFailed] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const savedCfg = models ? models.backends[models.provider] : undefined;
  const [keySaves, setKeySaves] = useState(0);
  const { test, testing, runTest } = useModelTest([models?.provider, savedCfg?.pi_provider, savedCfg?.has_key, savedCfg?.model, savedCfg?.base_url, keySaves, model.vals.provider, model.vals.acct, model.vals.mainModel].join('\n'));
  // The compatible service's address is the shell's `services.llm`: its card's draft or what 应用 saved, else as read here.
  const [llmUrl, setLlmUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    readServices().then(
      (s) => live && setLlmUrl(s.llm.url),
      (e) => console.error('reading services failed', e),
    );
    return () => {
      live = false;
    };
  }, []);
  const svc = String(model.value('svc') ?? models?.provider ?? 'chatgpt') as ModelProvider;
  const cfg = models?.backends[svc];
  const drafted = MODEL_DRAFTS.some((id) => id in model.draft) || (svc === 'compatible' && 'svc_llm' in model.draft);
  // The list and the rows written at once belong to the saved service.
  const svcDraft = 'svc' in model.draft || 'piProvider' in model.draft;
  const catalog = svcDraft ? null : listed;
  const picked = catalog?.models.find((m) => m.id === String(model.value('chatModel') ?? ''));
  const levels = svc === 'compatible' ? (model.value('reasoning') === true ? COMPATIBLE_THINKING : null) : picked?.reasoning ? picked.thinking_levels : null;
  const piProvider = String(model.value('piProvider') ?? '');
  const keySlot = svc !== 'pi_catalog' || !!piProvider;
  // Pi's catalog keeps one key, the saved catalog provider's.
  const otherCatalog = svc === 'pi_catalog' && piProvider !== (models?.backends.pi_catalog?.pi_provider ?? '');
  const llmCard = model.value('svc_llm');
  const llmAt = typeof llmCard === 'string' ? (JSON.parse(llmCard) as { url: string }).url : llmUrl;
  // Pi takes a compatible API on this machine without a key.
  const keyless = svc === 'compatible' && model.value('kernel') === 'pi' && llmAt !== null && isLoopback(llmAt);
  const noKey = keyless && model.value('acct') === 'local_no_auth';

  const took = (r: WireCatalog) => {
    setCatalog(r);
    if (r.providers?.length) setProviders(r.providers.filter((p) => !SVC.some((o) => o.value === p.id)).map((p) => ({ value: p.id, label: p.name })));
  };
  // Bumped as the list is cleared for another service: a 刷新列表 still out then answers for the one before.
  const listFor = useRef(0);
  const fetchCatalog = () => {
    const asked = listFor.current;
    setFetching(true);
    void readCatalog().then((r) => {
      if (asked !== listFor.current) return;
      took(r);
      model.notify({ message: t('shared.modelsFetched', { count: r.models.length }) });
    }, (e: unknown) => asked === listFor.current && model.notify({ message: t('shared.modelsFetchFailed', { error: failure(e).text }), severity: 'danger', persistent: true })).finally(() => setFetching(false));
  };
  // Read as the page opens: Pi's offline catalog, or a signed-in ChatGPT account's own list. A compatible API's list would
  // start its service, so it waits for 刷新列表.
  const gpt = models?.chatgpt;
  const gptSignedIn = !!gpt?.profiles.some((p) => p.id === gpt.active && p.connected);
  const signedIn = svc === 'chatgpt' && gptSignedIn;
  const auto = (!listsOwnModels(svc) || signedIn) && !svcDraft;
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

  // One list: the services, then Pi's catalog providers by name; the bare 其他（Pi 目录） stays while the catalog is unread.
  const known = providers.some((p) => p.value === piProvider);
  const svcOpts: Opt[] = [
    ...SVC.filter((o) => o.value !== 'pi_catalog' || providers.length === 0),
    ...providers.map((p) => ({ value: PI + p.value, label: t('model.piCatalog', { name: p.label }) })),
    ...(svc === 'pi_catalog' && piProvider && !known ? [{ value: PI + piProvider, label: t('model.piCatalog', { name: piProvider }) }] : []),
  ];
  const svcValue = svc === 'pi_catalog' && piProvider ? PI + piProvider : svc;
  const pickSvc = (v: string) => {
    if (v === svcValue) return;
    // A connection draft was made for the provider picked before.
    model.setDraft((d) => Object.fromEntries(Object.entries(d).filter(([id]) => !CONNECTION_DRAFTS.includes(id))));
    // agentd takes no key only for the compatible API.
    if (v !== 'compatible' && model.value('acct') === 'local_no_auth') model.set('acct', 'api_key');
    else if (v === 'compatible' && model.vals.acct === 'local_no_auth' && model.draft.acct === 'api_key') model.set('acct', 'local_no_auth');
    if (v.startsWith(PI)) {
      model.set('svc', 'pi_catalog');
      model.set('piProvider', v.slice(PI.length));
    } else model.set('svc', v);
  };

  // A provider's card says whether its saved key or account is in place; a catalog provider other than the saved one is unknown.
  const cardState = (v: string): [VisualStateKey, string] | null => {
    if (!models) return null;
    const key = (has: boolean | undefined): [VisualStateKey, string] => (has ? ['ok', t('engineSteps.provider.keySaved')] : ['idle', t('engineSteps.provider.noKey')]);
    if (v === 'chatgpt') return gptSignedIn ? ['ok', t('engineSteps.provider.connected')] : ['idle', t('engineSteps.provider.notConnected')];
    if (v === 'pi_catalog') return null;
    if (v.startsWith(PI)) return models.backends.pi_catalog?.pi_provider === v.slice(PI.length) ? key(models.backends.pi_catalog.has_key) : null;
    if (v === 'compatible' && models.provider === 'compatible' && model.vals.acct === 'local_no_auth') return ['ok', t('engineSteps.provider.keyless')];
    return key(models.backends[v as ModelProvider]?.has_key);
  };
  const off = ro || agentdOff;
  const cards = (opts: Opt[], label: string) => (
    <div className={steps.providers} role="radiogroup" aria-label={label}>
      {opts.map((o) => {
        const st = cardState(o.value);
        return (
          <button key={o.value} type="button" role="radio" className={steps.provider} aria-checked={o.value === svcValue} aria-disabled={off || undefined} onClick={() => !off && pickSvc(o.value)}>
            <span>{o.label}</span>
            {st && <StatusTag state={st[0]} label={st[1]} />}
          </button>
        );
      })}
    </div>
  );
  const catalogOpts = svcOpts.filter((o) => o.value.startsWith(PI));

  const applyLocalPreset = (name: string, url: string) => {
    const preset = JSON.stringify({ mode: 'url', url, ssh_host: '', start_script: '', command: '', cwd: '' });
    model.setDraft((d) => ({ ...d, svc: 'compatible', svc_llm: preset, acct: 'local_no_auth' }));
    // The model picked names one on the server before; the new one's list comes after 刷新列表.
    const dropped = url !== llmAt ? String(model.value('chatModel') ?? '') : '';
    if (url !== llmAt) model.set('chatModel', '');
    model.notify({ message: dropped ? t('engineSteps.localPreset.filledCleared', { name, url, model: dropped }) : t('engineSteps.localPreset.filled', { name, url }) });
  };

  return (
    <>
      <StepFold step="account">
        <SetRow id="svc" title={labelOf('svc')} desc={i18next.t('settings:rowDesc.svc')} tall control={models ? null : c.unread(labelOf('svc'))}>
          {models && cards(svcOpts.filter((o) => !o.value.startsWith(PI)), labelOf('svc'))}
          {models && catalogOpts.length > 0 && (
            <Fold label={t('engineSteps.moreProviders')} count={catalogOpts.length} autoOpen={svcValue.startsWith(PI)}>
              {cards(catalogOpts, t('engineSteps.moreProviders'))}
            </Fold>
          )}
        </SetRow>
        {svc === 'compatible' && (
          <SetRow
            id="svc_llm_presets"
            title={t('engineSteps.localPreset.title')}
            desc={t('engineSteps.localPreset.desc')}
            info={t('engineSteps.localPreset.info')}
            control={
              <>
                <Btn size="sm" variant="secondary" disabled={off} onClick={() => applyLocalPreset('Ollama', 'http://127.0.0.1:11434/v1')}>
                  {t('engineSteps.localPreset.fillOllama')}
                </Btn>
                <Btn size="sm" variant="secondary" disabled={off} onClick={() => applyLocalPreset('LM Studio', 'http://127.0.0.1:1234/v1')}>
                  {t('engineSteps.localPreset.fillLmStudio')}
                </Btn>
                <Btn size="sm" variant="text" onClick={() => openHelp({ guideId: 'local-models' })}>
                  {t('engineSteps.localPreset.guide')}
                </Btn>
              </>
            }
          />
        )}
        {llm}
        {svc !== 'chatgpt' && svc !== 'deepseek' && svc !== 'xai' && svc !== 'pi_catalog' && svc !== 'compatible' && <SetRow id="apiBase" title={labelOf('apiBase')} desc={i18next.t('settings:rowDesc.apiBase')} control={c.text('apiBase', labelOf('apiBase'), 'https://…')} />}
        {svc === 'compatible' ? (
          <SetRow
            id="apikey"
            title={labelOf('apikey')}
            desc={noKey ? t('model.noKeyNeeded') : cfg?.has_key ? t('model.keySavedIn') : keyCleared(models, svc) ? i18next.t('settings:model.keyCleared') : t('model.fillIn')}
            descTone={!noKey && !cfg?.has_key ? 'attention' : undefined}
            control={
              <>
                {keyless && c.seg('acct', keyOptions(model.value('acct')), false, 'API Key')}
                <Btn go onClick={() => goRow('svc_llm')}>
                  {t('shared.goConfigure')}
                </Btn>
              </>
            }
          />
        ) : (
          svc !== 'chatgpt' && (
            <SetRow
              id="apikey"
              title={labelOf('apikey')}
              desc={otherCatalog ? t('model.applyProviderFirst') : keyNote(models, svc)}
              descTone={!otherCatalog && !cfg?.has_key ? 'attention' : undefined}
              control={<ApiKeyControl key={svcValue} provider={svc} disabled={!keySlot} onSaved={() => setKeySaves((n) => n + 1)} />}
            />
          )
        )}
        {svc === 'chatgpt' && models && <ChatgptRow />}
        {provider}
      </StepFold>

      <StepFold step="model">
        <SetRow
          id="chatModel"
          title={labelOf('chatModel')}
          desc={picked ? modelCaps(picked) || i18next.t('settings:rowDesc.chatModel') : !catalog && catalogFailed ? t('shared.modelsFetchFailed', { error: catalogFailed }) : i18next.t('settings:rowDesc.chatModel')}
          control={
            <>
              {catalog?.models.length ? c.select('chatModel', catalog.models.map((m) => ({ value: m.id, label: m.name || m.id })), [], false, t('shared.defaultModel')) : c.text('chatModel', t('shared.defaultModel'), t('shared.modelId'))}
              <Btn loading={fetching} disabled={ro || svcDraft} disabledReason={svcDraft ? t('model.applyProviderFirst') : agentdOff ? t('shared.agentdOff') : t('shared.cantOperate')} onClick={fetchCatalog}>
                {t('shared.refreshList')}
              </Btn>
            </>
          }
        />
        {levels && (
          <SetRow id="think" title={labelOf('think')} desc={i18next.t('settings:rowDesc.think')} info={t('model.thinkInfo')} control={c.select('think', thinkOptions(levels))} />
        )}
        <SetRow
          id="mtest"
          title={labelOf('mtest')}
          desc={drafted ? t('model.applyAboveToTest') : i18next.t('settings:rowDesc.mtest')}
          control={
            <>
              {testing ? <StatusTag state="waiting" label={t('shared.testing')} /> : test && <StatusTag state={test.ok ? 'ok' : 'broken'} label={test.text} />}
              <Btn loading={testing} disabled={ro || drafted} disabledReason={drafted ? t('model.applyAbove') : agentdOff ? t('shared.agentdOff') : t('shared.cantOperate')} onClick={() => void runTest()}>
                {t('shared.test')}
              </Btn>
            </>
          }
        >
          {!testing && test?.note && (
            <Fold label={i18next.t('common:actions.details')}>
              <p className={services.stateNote}>{test.note}</p>
            </Fold>
          )}
          {!testing && test?.served != null && <ServedWindow n={test.served} />}
        </SetRow>
        {svc === 'compatible' && (
          <Fold label={t('engineSteps.more')} autoOpen={MORE.some((id) => id in model.draft || item === id)}>
            {(
              [
                ['ctxWindow', 4096, 2_000_000, 4096, i18next.t('settings:rowDesc.ctxWindow')],
                ['maxOut', 1024, 32_768, 1024, i18next.t('settings:rowDesc.maxOut')],
              ] as const
            ).map(([id, min, max, step, desc]) => (
              <SetRow
                key={id}
                id={id}
                title={labelOf(id)}
                desc={desc}
                control={
                  <NumberField label={labelOf(id)} value={Number(model.value(id) ?? min)} min={min} max={max} step={step} int format={formatTokens} snap freeInput disabled={ro || agentdOff || svcDraft} disabledReason={svcDraft ? t('model.applyProviderFirst') : agentdOff ? t('shared.agentdOff') : t('shared.cantOperate')} onChange={(n) => n != null && model.set(id, n)} />
                }
              />
            ))}
            <SetRow id="images" title={labelOf('images')} desc={i18next.t('settings:rowDesc.images')} control={c.toggle('images', labelOf('images'), svcDraft, t('model.applyProviderFirst'))} />
            <SetRow id="reasoning" title={labelOf('reasoning')} desc={i18next.t('settings:rowDesc.reasoning')} control={c.toggle('reasoning', labelOf('reasoning'), svcDraft, t('model.applyProviderFirst'))} />
          </Fold>
        )}
        {/* A runtime provider of Pi's own runs the runtime's model, not the connection's above. */}
        {String(model.value('provider') ?? '') !== '' && (
          <SetRow id="mainModel" title={labelOf('mainModel')} desc={i18next.t('settings:rowDesc.mainModel')} control={c.text('mainModel', labelOf('mainModel'), t('shared.modelId'))} />
        )}
        {routes}
      </StepFold>
    </>
  );
}
