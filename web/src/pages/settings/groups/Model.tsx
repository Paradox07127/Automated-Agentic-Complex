import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { formatTokens } from '../../../domain';
import i18next from '../../../i18n';
import { runtimeErrorOr } from '../../../domain/runtimeError';
import type { VisualStateKey } from '../../../domain/states';
import { Btn, Field, Fold, NumberField, StatusTag } from '../../../ui';
import { failure, readCatalog } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { COMPATIBLE_THINKING, listsOwnModels, modelCaps, SVC, thinkOptions, type Opt } from '../fields';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import type { ModelProvider, WireCatalog } from '../wire';
import { ApiKeyControl, keyNote } from './ApiKey';
import { StepFold } from './KernelSteps';
import steps from './KernelSteps.module.css';
import groups from '../groups.module.css';
import services from './Services.module.css';
import { ChatgptRow } from './ModelChatgpt';
import { OwnModelRows } from './OwnModel';
import { useModelTest } from './useModelTest';

const MORE = ['ctxWindow', 'maxOut', 'images', 'reasoning'];

const PI = 'pi:';

/** Tokens below which the character notes and tool descriptions no longer fit, so a local server cuts them off unasked. */
const ENOUGH_WINDOW = 16_384;

type ModelTest = ReturnType<typeof useModelTest>;

function ModelTestTag({ testing, test }: Pick<ModelTest, 'testing' | 'test'>) {
  const { t } = useTranslation('settingsGroups');
  return testing ? <StatusTag state="waiting" label={t('shared.testing')} /> : test && <StatusTag state={test.ok ? 'ok' : 'broken'} label={test.text} />;
}

/** The service's own text of a failed test, folded, and the window the local model's server holds the model with now. */
function ModelTestNote({ test }: Pick<ModelTest, 'test'>) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  return (
    <>
      {test?.note && (
        <Fold label={t('common:actions.details')}>
          <p className={services.stateNote}>{test.note}</p>
        </Fold>
      )}
      {test?.served != null && (
        <p className={groups.note}>
          {t('model.servedWindow', { n: test.served })}
          {test.served < ENOUGH_WINDOW && <span className={groups.att}> {t('model.servedWindowSmall')}</span>}
        </p>
      )}
    </>
  );
}

/** The key of the saved provider and, where it has one of its own, its API address: the address goes with the key, by one 保存. */
function ApiAccount({ svc, disabled }: { svc: ModelProvider; disabled: boolean }) {
  const { model, ro, agentdOff, models } = useSettings();
  const qc = useQueryClient();
  const [typed, setTyped] = useState<string | null>(null);
  const url = String(model.value('apiBase') ?? '');
  const moved = typed !== null && typed.trim() !== url;
  return (
    <>
      {(svc === 'anthropic' || svc === 'openai') && (
        <SetRow
          id="apiBase"
          title={labelOf('apiBase')}
          desc={i18next.t('settings:rowDesc.apiBase')}
          control={<Field label={labelOf('apiBase')} size="inline" placeholder="https://…" value={typed ?? url} disabled={ro || agentdOff || !models} onChange={setTyped} />}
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
            disabled={disabled}
            address={moved ? typed.trim() : undefined}
            onSaved={(r) => {
              setTyped(null);
              qc.setQueryData(['settings', 'models'], r);
            }}
          />
        }
      />
    </>
  );
}

export function PiSections({ provider, background }: { provider?: ReactNode; background?: ReactNode }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro, agentdOff, models, item } = useSettings();
  const c = useControls();
  const [catalog, setCatalog] = useState<WireCatalog | null>(null);
  const [providers, setProviders] = useState<WireCatalog['providers']>([]);
  const [piFileError, setPiFileError] = useState<string | null>(null);
  const [catalogFailed, setCatalogFailed] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const { test, testing, runTest } = useModelTest();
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
    void readCatalog().then((r) => {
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
  const svcOpts: Opt[] = [
    ...SVC.filter((o) => o.value !== 'pi_catalog' || providers.length === 0),
    ...providers.map((p) => ({ value: PI + p.id, label: t(p.user_key ? 'model.piUserKey' : 'model.piCatalog', { name: p.name }) })),
    ...(svc === 'pi_catalog' && piProvider && !known ? [{ value: PI + piProvider, label: t('model.piCatalog', { name: piProvider }) }] : []),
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

  // A provider's card says whether its saved key or account is in place; a catalog provider other than the saved one is unknown.
  const cardState = (v: string): [VisualStateKey, string] | null => {
    if (!models) return null;
    const key = (has: boolean | undefined): [VisualStateKey, string] => (has ? ['ok', t('engineSteps.provider.keySaved')] : ['idle', t('engineSteps.provider.noKey')]);
    if (v === 'chatgpt') return gptSignedIn ? ['ok', t('engineSteps.provider.connected')] : ['idle', t('engineSteps.provider.notConnected')];
    if (v === 'pi_catalog' || providers.some((p) => p.user_key && PI + p.id === v)) return null;
    if (v.startsWith(PI)) return models.backends.pi_catalog?.pi_provider === v.slice(PI.length) ? key(models.backends.pi_catalog.has_key) : null;
    return key(models.backends[v as ModelProvider]?.has_key);
  };
  const off = ro || agentdOff;
  const cards = (opts: Opt[], label: string) => (
    <div className={steps.providers} role="radiogroup" aria-label={label}>
      {opts.map((o) => {
        // The picked one's state is the account step's above.
        const st = o.value === svcValue ? null : cardState(o.value);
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

  return (
    <>
      <StepFold step="account">
        <SetRow id="svc" title={labelOf('svc')} desc={piFileError ? runtimeErrorOr(piFileError).label : i18next.t('settings:rowDesc.svc')} descTone={piFileError ? 'attention' : undefined} tall control={models ? null : c.unread(labelOf('svc'))}>
          {models && cards(svcOpts.filter((o) => !o.value.startsWith(PI)), labelOf('svc'))}
          {models && catalogOpts.length > 0 && (
            <Fold label={t('engineSteps.moreProviders')} count={catalogOpts.length} autoOpen={svcValue.startsWith(PI)}>
              {cards(catalogOpts, t('engineSteps.moreProviders'))}
            </Fold>
          )}
        </SetRow>
        {svc === 'compatible' ? <OwnModelRows /> : svc !== 'chatgpt' && <ApiAccount key={svcValue} svc={svc} disabled={svc === 'pi_catalog' && !piProvider} />}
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
              {catalog?.models.length ? c.select('chatModel', catalog.models.map((m) => ({ value: m.id, label: m.name || m.id })), false, t('shared.defaultModel')) : c.text('chatModel', t('shared.defaultModel'), t('shared.modelId'))}
              <Btn loading={fetching} disabled={ro} disabledReason={agentdOff ? t('shared.agentdOff') : t('shared.cantOperate')} onClick={fetchCatalog}>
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
          desc={i18next.t('settings:rowDesc.mtest')}
          control={
            <>
              <ModelTestTag testing={testing} test={test} />
              <Btn loading={testing} disabled={ro} disabledReason={agentdOff ? t('shared.agentdOff') : t('shared.cantOperate')} onClick={() => void runTest()}>
                {t('shared.test')}
              </Btn>
            </>
          }
        >
          <ModelTestNote test={test} />
        </SetRow>
        {svc === 'compatible' && (
          <Fold label={t('engineSteps.more')} autoOpen={item !== null && MORE.includes(item)}>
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
                  <NumberField label={labelOf(id)} value={Number(model.value(id) ?? min)} min={min} max={max} step={step} int format={formatTokens} snap freeInput disabled={ro || agentdOff} disabledReason={agentdOff ? t('shared.agentdOff') : t('shared.cantOperate')} onChange={(n) => n != null && model.set(id, n)} />
                }
              />
            ))}
            <SetRow id="images" title={labelOf('images')} desc={i18next.t('settings:rowDesc.images')} control={c.toggle('images', labelOf('images'))} />
            <SetRow id="reasoning" title={labelOf('reasoning')} desc={i18next.t('settings:rowDesc.reasoning')} control={c.toggle('reasoning', labelOf('reasoning'))} />
          </Fold>
        )}
        {/* A runtime provider of Pi's own runs the runtime's model, not the connection's above. */}
        {String(model.value('provider') ?? '') !== '' && (
          <SetRow id="mainModel" title={labelOf('mainModel')} desc={i18next.t('settings:rowDesc.mainModel')} control={c.text('mainModel', labelOf('mainModel'), t('shared.modelId'))} />
        )}
        {background}
      </StepFold>
    </>
  );
}
