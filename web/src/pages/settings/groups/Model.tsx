import { useEffect, useState, type ReactNode } from 'react';
import { formatTokens } from '../../../domain';
import { Btn, Select } from '../../../ui';
import { StatusLamp, Stepper } from '../../../ui/game';
import { failure, readCatalog, readServices, testModels } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { COMPATIBLE_THINKING, isLoopback, keyOptions, listsOwnModels, modelCaps, modelTestText, SVC, thinkOptions, type Opt } from '../fields';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import type { ModelProvider, WireCatalog } from '../wire';
import { ApiKeyControl, keyNote } from './ApiKey';
import { ChatgptRow } from './ModelChatgpt';

const CONNECTION_DRAFTS = ['apiBase', 'chatModel', 'ctxWindow', 'maxOut', 'images', 'reasoning', 'think'];
const MODEL_DRAFTS = ['svc', 'piProvider', ...CONNECTION_DRAFTS, 'acct'];

/** A Pi catalog provider in the one 模型提供方 list. */
const PI = 'pi:';

/**
 * 内核 with Pi as the kernel: 账号 │ Pi, the provider (one list, Pi's catalog providers included) with its key or ChatGPT
 * account and the runtime's `provider` row, then 模型, Pi's default model and a connection test, with `routes` under it. A 兼容 API's
 * address and key are its card's in 服务.
 */
export function PiSections({ provider, routes }: { provider?: ReactNode; routes?: ReactNode }) {
  const { model, ro, agentdOff, models, goRow } = useSettings();
  const c = useControls();
  const [listed, setCatalog] = useState<WireCatalog | null>(null);
  const [providers, setProviders] = useState<Opt[]>([]);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  // The compatible service's address is the shell's `services.llm`.
  const [llmUrl, setLlmUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    readServices().then(
      (s) => live && setLlmUrl(s.llm.url),
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  const svc = String(model.value('svc') ?? models?.provider ?? 'chatgpt') as ModelProvider;
  const cfg = models?.backends[svc];
  const drafted = MODEL_DRAFTS.some((id) => id in model.draft);
  // The list and the rows written at once belong to the saved service.
  const svcDraft = 'svc' in model.draft || 'piProvider' in model.draft;
  const catalog = svcDraft ? null : listed;
  const picked = catalog?.models.find((m) => m.id === String(model.value('chatModel') ?? ''));
  const levels = svc === 'compatible' ? (model.value('reasoning') === true ? COMPATIBLE_THINKING : null) : picked?.reasoning ? picked.thinking_levels : null;
  const piProvider = String(model.value('piProvider') ?? '');
  const keySlot = svc !== 'pi_catalog' || !!piProvider;
  // Pi takes a compatible API on this machine without a key.
  const keyless = svc === 'compatible' && model.value('kernel') === 'pi' && llmUrl !== null && isLoopback(llmUrl);
  const noKey = keyless && model.value('acct') === 'local_no_auth';
  const fail = (what: string) => (e: unknown) => model.notify({ message: `${what}：${failure(e).text}`, severity: 'danger', persistent: true });

  const took = (r: WireCatalog) => {
    setCatalog(r);
    if (r.providers?.length) setProviders(r.providers.filter((p) => !SVC.some((o) => o.value === p.id)).map((p) => ({ value: p.id, label: p.name })));
  };
  const fetchCatalog = () =>
    void readCatalog().then((r) => {
      took(r);
      model.notify({ message: `已获取模型列表：${r.models.length} 个可用` });
    }, fail('未能获取模型列表'));
  // Read as the page opens: Pi's offline catalog, or a signed-in ChatGPT account's own list. A compatible API's list would
  // start its service, so it waits for 刷新列表.
  const gpt = models?.chatgpt;
  const signedIn = svc === 'chatgpt' && !!gpt?.profiles.some((p) => p.id === gpt.active && p.connected);
  const auto = (!listsOwnModels(svc) || signedIn) && !svcDraft;
  useEffect(() => {
    setCatalog(null);
    if (!auto) return;
    let live = true;
    readCatalog().then(
      (r) => live && took(r),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [auto, svc, cfg?.pi_provider, gpt?.active]);
  const runTest = async () => {
    setTesting(true);
    try {
      const r = await testModels();
      setTest({ ok: r.ok, text: `已连通 │ ${modelTestText(r)}` });
    } catch (e) {
      setTest({ ok: false, text: `未能连通：${failure(e).text}` });
    }
    setTesting(false);
  };

  // One list: the services, then Pi's catalog providers by name; the bare 其他（Pi 目录） stays while the catalog is unread.
  const known = providers.some((p) => p.value === piProvider);
  const svcOpts: Opt[] = [
    ...SVC.filter((o) => o.value !== 'pi_catalog' || providers.length === 0),
    ...providers.map((p) => ({ value: PI + p.value, label: `${p.label}（Pi 目录）` })),
    ...(svc === 'pi_catalog' && piProvider && !known ? [{ value: PI + piProvider, label: `${piProvider}（Pi 目录）` }] : []),
  ];
  const svcValue = svc === 'pi_catalog' && piProvider ? PI + piProvider : svc;
  const pickSvc = (v: string) => {
    if (v === svcValue) return;
    // A connection draft was made for the provider picked before.
    model.setDraft((d) => Object.fromEntries(Object.entries(d).filter(([id]) => !CONNECTION_DRAFTS.includes(id))));
    if (v.startsWith(PI)) {
      model.set('svc', 'pi_catalog');
      model.set('piProvider', v.slice(PI.length));
    } else model.set('svc', v);
  };

  return (
    <>
      <SetSection title="账号 │ Pi">
        <SetRow id="svc" title={labelOf('svc')} control={<Select label={labelOf('svc')} value={svcValue} options={svcOpts} disabled={ro || agentdOff} onChange={pickSvc} />} />
        {svc !== 'chatgpt' && svc !== 'deepseek' && svc !== 'xai' && svc !== 'pi_catalog' && svc !== 'compatible' && <SetRow id="apiBase" title={labelOf('apiBase')} control={c.text('apiBase', labelOf('apiBase'), 'https://…')} />}
        {svc === 'compatible' ? (
          <SetRow
            id="apikey"
            title={labelOf('apikey')}
            desc={noKey ? '本机连接无需配置密钥' : cfg?.has_key ? '密钥已保存于「设置 › 服务 › 自建模型接口」' : '请在「设置 › 服务 › 自建模型接口」填写地址与 API Key'}
            descTone={!noKey && !cfg?.has_key ? 'attention' : undefined}
            control={
              <>
                {keyless && c.seg('acct', keyOptions(model.value('acct')), false, 'API Key')}
                <Btn go onClick={() => goRow('svc_llm', 'services')}>
                  前往配置
                </Btn>
              </>
            }
          />
        ) : (
          svc !== 'chatgpt' && (
            <SetRow
              id="apikey"
              title={labelOf('apikey')}
              desc={keyNote(cfg?.has_key === true)}
              descTone={!cfg?.has_key ? 'attention' : undefined}
              control={<ApiKeyControl key={svcValue} provider={svc} disabled={!keySlot} />}
            />
          )
        )}
        {svc === 'chatgpt' && <ChatgptRow />}
        {provider}
      </SetSection>

      <SetSection title="模型">
        <SetRow
          id="chatModel"
          title={labelOf('chatModel')}
          desc={picked ? modelCaps(picked) || undefined : undefined}
          control={
            <>
              {catalog?.models.length ? c.select('chatModel', catalog.models.map((m) => ({ value: m.id, label: m.name || m.id })), [], false, '默认模型') : c.text('chatModel', '默认模型', '模型 ID')}
              <Btn disabled={ro || svcDraft} disabledReason="请先应用模型提供方的更改" onClick={fetchCatalog}>
                刷新列表
              </Btn>
            </>
          }
        />
        {svc === 'compatible' && (
          <>
            {(
              [
                ['ctxWindow', 4096, 2_000_000, 4096],
                ['maxOut', 1024, 32_768, 1024],
              ] as const
            ).map(([id, min, max, step]) => (
              <SetRow
                key={id}
                id={id}
                title={labelOf(id)}
                indent
                control={
                  <Stepper label={labelOf(id)} value={Number(model.value(id) ?? min)} min={min} max={max} step={step} format={formatTokens} freeInput solid disabled={ro || agentdOff || svcDraft} disabledReason="请先应用模型提供方的更改" onChange={(n) => model.set(id, n)} />
                }
              />
            ))}
            <SetRow id="images" title={labelOf('images')} indent control={c.toggle('images', labelOf('images'), svcDraft, '请先应用模型提供方的更改')} />
            <SetRow id="reasoning" title={labelOf('reasoning')} indent control={c.toggle('reasoning', labelOf('reasoning'), svcDraft, '请先应用模型提供方的更改')} />
          </>
        )}
        {levels && (
          <SetRow id="think" title={labelOf('think')} info="等级越高，模型推理越充分，复杂问题回答更准确，但响应耗时与 Token 用量也会相应增加。" control={c.select('think', thinkOptions(levels))} />
        )}
        <SetRow
          id="mtest"
          title={labelOf('mtest')}
          desc={drafted ? '请先应用上方更改再进行测试' : undefined}
          control={
            <>
              {test && <StatusLamp size="sm" state={test.ok ? 'ok' : 'broken'} label={test.text} />}
              <Btn loading={testing} disabled={ro || drafted} disabledReason="请先应用上方更改" onClick={() => void runTest()}>
                测试
              </Btn>
            </>
          }
        />
        {routes}
      </SetSection>
    </>
  );
}
