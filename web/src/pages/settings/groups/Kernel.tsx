import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { formatTokens, type RuntimeInfo } from '../../../domain';
import i18next from '../../../i18n';
import { KernelChain, kernelBreak } from '../../../features/kernel';
import { usePlugins } from '../../../shell/plugins';
import { kernelOff } from '../../../shell/switches';
import { Btn, Fold, Missing, RadioDot, Select, Skel, StatusTag, Table, TableCell, TableHead, TableRow } from '../../../ui';
import { LoadBar } from '../../../ui/game';
import { readLocalKernels } from '../api';
import { useControls } from '../controls';
import { SettingsCtx, useSettings } from '../ctx';
import { unreadText } from '../diag';
import { acctOptions, effortOptions, modelOptions, providerOptions, ROUTES, routeIds, RUNSRC, RUNTIME_EFFORT, type ProviderProfile } from '../fields';
import { selectedKernel } from '../flip';
import { labelOf, useRowShown } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { Slab } from '../Slab';
import { runtimeProblem } from '../runtimeProblem';
import { useKernelActions } from '../useKernelActions';
import { ApiKeyControl, keyNote } from './ApiKey';
import { AcpAgentSlab, useAcpAgents, type AcpState } from './KernelAcp';
import { breakLabel, KernelCard, readyOf, usable } from './KernelCard';
import { KernelLoginRow } from './KernelLogin';
import { KernelPi, PathRow, WorkspaceRow } from './KernelPi';
import { KernelRoutes, useKernelModels, type KernelModels } from './KernelRoutes';
import { capOf, engineStop, KernelSteps, OTHERS, piAccount, providerName, signInWord, stepDrafted, stepRow, StepFold, stepOfRow, StepsCtx, stepStates, useChainFix, type StepCell, type StepId } from './KernelSteps';
import { PiSections } from './Model';
import { ServiceCards, useServices } from './ServicesData';
import { RowSource } from '../RowSource';
import { AgentActSection } from './WebAccess';
import band from '../band.module.css';
import styles from '../groups.module.css';

export function KernelGroup() {
  const { t } = useTranslation(['settingsGroups', 'settings', 'common']);
  const { model, agentdOff, runtime } = useSettings();
  const plugins = usePlugins();
  const shown = useRowShown();
  const acp = useAcpAgents(agentdOff, plugins.harness_bridge || model.value(OTHERS) === true);
  const selected = selectedKernel(model, runtime);
  const pi = selected === 'pi';
  // A gated pick drafts harness_bridge on.
  const on = !kernelOff(pi, (id) => plugins[id] || (id === 'harness_bridge' && model.value(OTHERS) === true));
  const mainKey = pi ? '' : selected === 'acp' ? `acp:${String(model.value('acpAgent') ?? '')}` : selected;
  const routeKeys = shown('routes') ? ROUTES.map((p) => String(model.value(routeIds(p).kernel) ?? '')) : [];
  const w = runtime?.wire;
  // agentd lists with the saved kernel's settings, so applying them reads the lists again.
  const models = useKernelModels(on && runtime ? [mainKey, ...routeKeys] : [], [w?.backend, w?.acp_agent, w?.auth_source, w?.executable].join('\n'));
  const routes = shown('routes') && <KernelRoutes agents={acp.list?.agents ?? []} models={models} />;
  // With the backend down the card, config.json's, stays usable in its own section below.
  const llm = agentdOff ? null : <LlmCard />;
  const sections = runtime && (
    <EngineSteps acp={acp} models={models}>
      <StepFold step="who">
        {!on && <div className={band.fold}>{t('kernel.offHint')}</div>}
        <OffReadOnly off={!on}>
          <KernelPick acp={acp} />
        </OffReadOnly>
      </StepFold>
      <OffReadOnly off={!on}>
        {pi ? <PiSections provider={<ProviderRow />} routes={routes} llm={llm} /> : <OtherSections acp={acp} routes={routes} mainKey={mainKey} models={models} llm={llm} />}
        <CapsSection />
        <RunSection />
      </OffReadOnly>
    </EngineSteps>
  );
  return (
    <>
      {sections}
      {agentdOff ? (
        <SetSection title={t('engineSteps.llmSection')}>
          <p className={styles.note}>{t('engineSteps.agentdOff')}</p>
          <LlmCard />
        </SetSection>
      ) : !sections && (
        <>
          {on && <Skel rows={6} label={t('kernel.readingState')} />}
          <SetSection title={t('engineSteps.account')}>{llm}</SetSection>
        </>
      )}
      <AgentActSection />
    </>
  );
}

function EngineSteps({ acp, models: kernelModels, children }: { acp: AcpState; models: KernelModels; children: ReactNode }) {
  const { t } = useTranslation(['settingsGroups', 'settings']);
  const { model, runtime, models, item, hl, goRow } = useSettings();
  const rt = runtime!;
  const vals = model.vals;
  const savedPi = rt.selected === 'pi';
  const cur = rt.runtimes.find((r) => r.id === rt.selected);
  const stop = engineStop(vals, rt, models);
  const states = stepStates(stop);
  const chain = useChainFix(savedPi ? undefined : cur);

  const agent = rt.wire.acp_agent ? (acp.list?.agents.find((a) => a.id === rt.wire.acp_agent)?.name ?? rt.wire.acp_agent) : null;
  const who = cur ? (cur.id === 'acp' && agent ? `${cur.name} │ ${agent}` : cur.name) : rt.selected;
  const gpt = models?.chatgpt;
  const gptActive = gpt?.profiles.find((p) => p.id === gpt.active && p.connected);
  const account = savedPi
    ? models
      ? [providerName(models), models.provider === 'chatgpt' ? (gptActive?.email || t('engineSteps.provider.connected')) : models.provider === 'compatible' && vals.acct === 'local_no_auth' ? t('engineSteps.provider.keyless') : t('engineSteps.provider.keySaved')].join(' │ ')
      : t('shared.unread')
    : cur ? signInWord(cur) : '';
  const savedKey = rt.selected === 'acp' ? `acp:${String(rt.wire.acp_agent ?? '')}` : rt.selected;
  const mainModel = String(vals.mainModel ?? '');
  const modelValue = savedPi
    ? String(vals.chatModel ?? '') || t('shared.defaultModel')
    : [modelOptions(kernelModels.lists[savedKey] ?? [], mainModel).find((o) => o.value === mainModel)?.label ?? mainModel,
        RUNTIME_EFFORT.find((o) => o.value === String(vals.mainEffort ?? ''))?.label].filter(Boolean).join(' │ ');
  const done: Record<StepId, string> = { who, account, model: modelValue };
  const wait: Record<StepId, string> = { who: '', account: t('engineSteps.waitPrev'), model: t('engineSteps.waitAccount') };
  const fixBtn = stop?.fix && (
    <Btn size="sm" go onClick={() => goRow(stop.fix!.row)}>
      {stop.fix.label}
    </Btn>
  );
  const cells: StepCell[] = (['who', 'account', 'model'] as const).map((id) => {
    const state = states[id];
    if (state === 'stop') return { id, state, value: stop!.reason, ...(id === 'account' && chain ? chain : { acts: fixBtn }) };
    if (state === 'wait') return { id, state, value: wait[id] };
    const test = id === 'model' && savedPi && (
      <Btn size="sm" variant="link" onClick={() => goRow('mtest')}>
        {t('shared.testConnection')}
      </Btn>
    );
    return { id, state, value: done[id], ...(test ? { acts: test } : {}) };
  });

  // A link into a step opens it, even one folded by hand.
  const target = item ?? hl;
  const [toggled, setToggled] = useState<Partial<Record<StepId, boolean>>>({});
  const [seen, setSeen] = useState<string | null>(null);
  if (seen !== target) {
    setSeen(target);
    const s = target ? stepOfRow(target) : null;
    if (s) setToggled((o) => ({ ...o, [s]: true }));
  }
  const selected = String(model.value('kernel'));
  const acpOwn = selected === 'acp' && model.value('acpAgent') !== 'deepseek-harness';
  const anchor = (s: StepId) => (s === 'account' && acpOwn ? 'kernelLogin' : stepRow(s, selected === 'pi'));
  const steps = {
    open: (s: StepId) => toggled[s] ?? (states[s] === 'stop' || stepDrafted(s, model.draft)),
    summary: (s: StepId) => cells.find((c) => c.id === s)!.value,
    toggle: (s: StepId, o: boolean) => setToggled((x) => ({ ...x, [s]: o })),
  };
  return (
    <StepsCtx.Provider value={steps}>
      <KernelSteps cells={cells} anchor={anchor} onOpen={(s) => steps.toggle(s, true)} />
      {children}
    </StepsCtx.Provider>
  );
}

function LlmCard() {
  const s = useServices();
  return (
    <RowSource of="native">
      <ServiceCards s={s} ids={['llm']} />
    </RowSource>
  );
}

function OffReadOnly({ off, children }: { off: boolean; children: ReactNode }) {
  const { t } = useTranslation('settingsGroups');
  const ctx = useSettings();
  return off ? <SettingsCtx.Provider value={{ ...ctx, ro: true, roReason: t('kernel.offHint') }}>{children}</SettingsCtx.Provider> : children;
}

/** The vendors' npm packages; both need Node.js. */
const INSTALL: Partial<Record<string, string>> = { codex: 'npm install -g @openai/codex', claude: 'npm install -g @anthropic-ai/claude-code' };

function KernelPick({ acp }: { acp: AcpState }) {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, runtime, item, agentdOff, runtimeChecking, models } = useSettings();
  const k = useKernelActions();
  // Pi's account as step ② judges it, picked or not; agentd judges a runtime provider of Pi's own.
  const piStop = models && !runtime!.wire.provider ? piAccount(models, model.vals) : null;
  const selected = String(model.value('kernel'));
  const list = runtime!.runtimes;
  const cur = list.find((r) => r.id === model.vals.kernel) ?? list.find((r) => r.id === runtime!.selected) ?? list[0];
  const altOf = (r: RuntimeInfo) => (readyOf(r) ? null : (list.find((x) => x.id !== r.id && usable(x) && readyOf(x)) ?? null));
  // The current kernel's chain is already on its card; a picked one that is not ready shows its own under the table.
  const picked = list.find((r) => r.id === selected && r.id !== cur?.id && !readyOf(r)) ?? null;
  const switchTo = (id: string) => void k.onSwitch(id, list.find((x) => x.id === id)?.name ?? id);
  const scanning = i18next.t('settings:runtimeError.runtime_discovery_pending');
  const curReady = cur ? (cur.id === runtime!.selected ? runtime!.ready : readyOf(cur)) : false;
  const othersOn = model.value(OTHERS) === true;
  // A kernel agentd turned away for its plug-in: picking it also drafts the plug-in on, applied with the kernel; it runs after
  // the backend restart.
  const gated = (r: RuntimeInfo) => !usable(r) && r.reason === 'plugin_off' && r.id !== 'pi';
  // Why a usable kernel is not ready, null when it is: its discovery row knows nothing of Pi's connection or the ACP agent; agentd judges the saved one.
  const notReady = (r: RuntimeInfo): string | null => {
    if (r.id === 'acp' && !model.value('acpAgent')) return t('kernel.pickAcpFirst');
    if (r.id === runtime!.selected && !runtime!.ready && runtime!.error) return runtimeProblem(runtime!.error, r.id, model.vals).label;
    if (r.id === 'pi' && piStop) return t('kernel.status.notReady');
    const bi = kernelBreak(r);
    return bi < 0 ? null : (breakLabel(bi) ?? t('kernel.status.notReady'));
  };
  const pick = (id: string) => {
    const r = list.find((x) => x.id === id);
    if (ro || !r || id === selected) return;
    if (!usable(r) && !gated(r)) return;
    // A picked executable belongs to the kernel it was picked for; agentd drops the saved one on a switch.
    model.setDraft(({ exe: _exe, [OTHERS]: _others, ...rest }) => (gated(r) && model.vals[OTHERS] !== true ? { ...rest, [OTHERS]: true } : rest));
    model.set('kernel', id);
  };
  return (
    <>
      {cur && <KernelCard cur={cur} altOf={altOf} onSwitch={switchTo} />}
      <div className={styles.sub}>
        <Fold label={i18next.t('settings:fold.changeKernel')} autoOpen={!curReady || item === 'kernel' || 'kernel' in model.draft}>
          <Slab id="kernel" label={labelOf('kernel')}>
            <Table
              label={t('shared.table.kernel')}
              selected={selected}
              onSelect={pick}
              head={
                <TableHead>
                  <TableCell head />
                  <TableCell head>{t('shared.table.kernel')}</TableCell>
                  <TableCell head>{t('shared.table.version')}</TableCell>
                  <TableCell head>{t('shared.table.source')}</TableCell>
                  <TableCell head>{t('kernel.loginHead')}</TableCell>
                  <TableCell head>{t('shared.table.status')}</TableCell>
                </TableHead>
              }
            >
              {list.map((r) => {
                const on = selected === r.id;
                const why = notReady(r);
                const status = gated(r) ? (othersOn ? t('kernel.status.restartToUse') : t('kernel.status.offWillEnable')) : r.pending ? scanning : !usable(r) ? t('kernel.status.unavailable') : (why ?? t('kernel.status.ready'));
                return (
                  <TableRow key={r.id} id={r.id}>
                    <TableCell>
                      <RadioDot size="sm" checked={on} label={r.name} disabled={ro || (!usable(r) && !gated(r))} />
                    </TableCell>
                    <TableCell>{r.name}</TableCell>
                    {gated(r) && r.id !== 'acp' ? <OffCells id={r.id} /> : (
                      <>
                        <TableCell mono>{r.version ?? <Missing why={r.path ? 'unsupported' : 'na'} />}</TableCell>
                        <TableCell>
                          {r.path ? (RUNSRC.find((o) => o.value === r.runtime_source)?.label ?? <Missing why="unsupported" />) : r.id === 'acp' ? <Missing why="na" /> : r.id === 'pi' && usable(r) ? t('shared.builtIn') : r.pending ? scanning : t('kernel.notDetected')}
                        </TableCell>
                        <TableCell>{r.id === 'acp' ? <Missing why="na" /> : r.id === runtime!.selected && runtime!.error === 'pi_connection_missing' ? t('kernel.piNoConnection') : r.id === 'pi' && piStop ? piStop.reason : r.authenticated == null ? t('kernel.noLogin') : r.path ? (r.authenticated ? t('shared.signedIn') : t('shared.notSignedIn')) : <Missing why="na" />}</TableCell>
                      </>
                    )}
                    <TableCell>
                      <span className={styles.wrapTag}>
                        <StatusTag state={usable(r) && why == null ? 'ok' : gated(r) || r.pending ? 'idle' : 'broken'} label={status} />
                      </span>
                      {model.draft.kernel === r.id && <span className={styles.att}> {t('shared.notApplied')}</span>}
                    </TableCell>
                  </TableRow>
                );
              })}
            </Table>
            {picked && <KernelChain runtime={picked} alternative={altOf(picked)} onCopy={k.onCopy} onRunInTerminal={k.onRunInTerminal} onSwitch={switchTo} />}
            {list.map((r) => {
              const cmd = r.reason === 'runtime_missing' ? INSTALL[r.id] : undefined;
              return cmd && (
                <div key={r.id} className={styles.note}>
                  {t('kernel.install', { name: r.name })}
                  <div>
                    <code>{cmd}</code>{' '}
                    <Btn size="sm" variant="ghost" icon="copy" onClick={() => k.onCopy(cmd)}>
                      {i18next.t('common:actions.copy')}
                    </Btn>
                    <Btn size="sm" variant="ghost" icon="ext" onClick={() => k.onRunInTerminal(cmd)}>
                      {i18next.t('features:kernel.runInTerminal')}
                    </Btn>
                    <Btn size="sm" loading={runtimeChecking} disabled={agentdOff} disabledReason={t('shared.agentdOff')} onClick={() => void k.recheck(r.name, r.id)}>
                      {t('shared.recheck')}
                    </Btn>
                  </div>
                </div>
              );
            })}
          </Slab>
        </Fold>
      </div>
      {selected === 'acp' && <AcpAgentSlab acp={acp} onSwitch={switchTo} />}
    </>
  );
}

/** Version, source and sign-in of a CLI kernel while its plug-in is off: agentd's runtime lists none then, so the first-run guide's list says them. */
function OffCells({ id }: { id: string }) {
  const { t } = useTranslation('settingsGroups');
  const q = useQuery({ queryKey: ['settings', 'local-kernels'], queryFn: readLocalKernels, staleTime: 30_000 });
  const k = q.data?.kernels.find((x) => x.backend === id);
  const source = q.isPending ? i18next.t('settings:runtimeError.runtime_discovery_pending')
    : !k ? t('shared.unread') : k.state === 'missing' ? t('kernel.notDetected') : RUNSRC.find((o) => o.value === 'local')!.label;
  return (
    <>
      <TableCell mono>{k?.version ?? <Missing why="na" />}</TableCell>
      <TableCell>{source}</TableCell>
      <TableCell>{k?.state === 'ready' ? t('shared.signedIn') : k?.state === 'signed_out' ? t('shared.notSignedIn') : <Missing why="na" />}</TableCell>
    </>
  );
}

function OtherSections({ acp, routes, mainKey, models: kernelModels, llm }: { acp: AcpState; routes: ReactNode; mainKey: string; models: KernelModels; llm: ReactNode }) {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, agentdOff, runtime, models } = useSettings();
  const c = useControls();
  const selected = String(model.value('kernel'));
  const isAcp = selected === 'acp';
  // An ACP agent and Claude Code use only their own login.
  const ownLogin = isAcp || selected === 'claude';
  const savedAgent = runtime!.wire.acp_agent;
  // DeepSeek Harness has no ACP sign-in: its own choice of the DeepSeek account or the app's DeepSeek key.
  const dsh = isAcp && model.value('acpAgent') === 'deepseek-harness';
  // A method that takes an API key or a gateway needs input this page does not collect.
  const savedMethods = (acp.list?.agents.find((a) => a.id === savedAgent && a.source === runtime!.wire.acp_launcher)?.probe?.auth_methods ?? []).filter(
    (m) => !m._meta || !('api-key' in m._meta || 'gateway' in m._meta),
  );
  // Sign-in acts on the saved kernel: a picked but unapplied one waits for 应用.
  const loginShown = runtime!.selected === selected && !('acct' in model.draft) && !('acpAgent' in model.draft) &&
    (dsh ? runtime!.wire.auth_source === 'existing_login' : isAcp ? !!savedAgent : (selected === 'codex' || selected === 'claude') && runtime!.wire.auth_source === 'product_login');
  const acctShown = !isAcp || dsh;
  const keyed = acctShown && model.value('acct') === 'api_key';
  const keyProvider = dsh ? 'deepseek' : 'openai';
  const list = kernelModels.lists[mainKey] ?? null;
  const mainModel = String(model.value('mainModel') ?? '');
  return (
    <>
      <StepFold step="account">
        {acctShown && (
          <SetRow
            id="acct"
            title={labelOf('acct')}
            desc={
              model.value('acct') === 'api_key' ? t(dsh ? 'kernel.acct.dshKey' : 'kernel.acct.api_key')
                : dsh ? t('kernel.acct.dshLogin')
                : model.value('acct') === 'product_login' ? t('kernel.acct.product_login')
                : t('kernel.acct.own')
            }
            info={t('kernel.acct.info')}
            control={c.select('acct', acctOptions(dsh ? 'deepseek-harness' : selected, model.value('acct')))}
          />
        )}
        {keyed && (
          <SetRow
            id="apikey"
            title={labelOf('apikey')}
            desc={keyNote(models, keyProvider)}
            control={<ApiKeyControl key={keyProvider} provider={keyProvider} />}
          />
        )}
        {loginShown && <KernelLoginRow backend={dsh ? 'deepseek' : selected} methods={dsh ? [] : savedMethods} />}
        {!ownLogin && <ProviderRow />}
        {!acctShown && !loginShown && <p className={styles.note}>{t('kernel.acpOwnLogin')}</p>}
        {llm}
      </StepFold>
      <StepFold step="model">
        <SetRow
          id="mainModel"
          title={labelOf('mainModel')}
          desc={list ? i18next.t('settings:rowDesc.mainModel') : kernelModels.failed[mainKey] ? t('shared.modelsFetchFailed', { error: kernelModels.failed[mainKey] }) : t('kernel.mainModelDesc')}
          control={
            <>
              {list ? c.select('mainModel', modelOptions(list, mainModel)) : c.text('mainModel', labelOf('mainModel'), t('shared.modelId'))}
              <Btn loading={kernelModels.refreshing === mainKey} disabled={ro || agentdOff || mainKey === 'acp:'} disabledReason={mainKey === 'acp:' ? t('kernel.pickAcpFirst') : agentdOff ? t('shared.agentdOff') : t('shared.cantOperate')} onClick={() => kernelModels.refresh(mainKey)}>
                {t('shared.refreshList')}
              </Btn>
            </>
          }
        />
        <SetRow id="mainEffort" title={labelOf('mainEffort')} desc={i18next.t('settings:rowDesc.mainEffort')} info={t('kernel.effortInfo')} control={c.select('mainEffort', effortOptions(list, mainModel, String(model.value('mainEffort') ?? '')))} />
        {routes}
      </StepFold>
    </>
  );
}

function ProviderRow() {
  const { model, ro, agentdOff, runtime } = useSettings();
  const profiles = (runtime!.wire as { provider_profiles?: ProviderProfile[] }).provider_profiles ?? [];
  const pick = (x: string) => {
    model.set('provider', x);
    const need = profiles.find((p) => p.id === x)?.auth_source;
    if (need && model.value('acct') !== need) model.set('acct', need);
    // The default account hides the runtime model row; a model left there would still override the connection's.
    if (x === '' && model.value('kernel') === 'pi') model.set('mainModel', '');
    // Leaving the default account undoes that clearing; set drops the draft when it equals the saved model.
    else if (x !== '' && model.draft.mainModel === '') model.set('mainModel', model.vals.mainModel ?? '');
  };
  return (
    <SetRow
      id="provider"
      title={labelOf('provider')}
      desc={i18next.t('settings:rowDesc.provider')}
      control={<Select label={labelOf('provider')} value={String(model.value('provider') ?? '')} options={providerOptions(String(model.value('kernel')), profiles)} disabled={ro || agentdOff} onChange={pick} />}
    />
  );
}

function CapsSection() {
  const { t } = useTranslation('settingsGroups');
  const c = useControls();
  const shown = useRowShown();
  const { model, diag, hl } = useSettings();
  const rate = t('kernel.perMillion');
  const used = diag.usage;
  // Caps whose last typed number was 0 or less, refused; their min is 0 so a negative arrives clamped to 0 instead of raised to a valid cap.
  const [bad, setBad] = useState<Record<string, boolean>>({});
  const put = (id: string) => (n: number | null) => {
    const no = n != null && n <= 0;
    setBad((b) => ({ ...b, [id]: no }));
    if (!no) model.set(id, n);
  };
  // Going into the box or editing it takes the refusal down: the field calls `set` only for a value other than the saved one.
  const edit = (id: string, num: ReactNode) => {
    const ok = () => setBad((b) => ({ ...b, [id]: false }));
    return (
      <span style={{ display: 'contents' }} onFocus={ok} onChange={ok}>
        {num}
      </span>
    );
  };
  const [usd, tokens] = (
    [
      ['capUsd', t('kernel.usedUsd'), used?.usd, (n: number) => `$${n.toFixed(2)}`, { max: 10000, prefix: '$' }],
      ['capTokens', t('kernel.usedTokens'), used?.tokens, formatTokens, { max: 1e12, step: 100000, int: true }],
    ] as const
  ).map(([id, label, n, text, range]) => (
    <SetRow
      key={id}
      id={id}
      title={labelOf(id)}
      desc={(bad[id] && t('kernel.capBad')) || (!used && unreadText(diag, 'usage')) || i18next.t(`settings:rowDesc.${id}`)}
      descTone={bad[id] ? 'bad' : undefined}
      keepDesc={bad[id]}
      control={
        <>
          {n !== undefined && <Used label={label} used={n} cap={capOf(model.vals, id)} text={text(n)} />}
          {edit(id, c.num(id, { min: 0, nullable: true, ...range, set: put(id) }))}
        </>
      }
    />
  ));
  const more = ['capTokens', 'unpricedIn', 'unpricedOut'].filter(shown);
  return (
    <SetSection title={t('engineSteps.costSection')}>
      {usd}
      <Fold label={t('engineSteps.more')} summary={more.map(labelOf).join(' │ ')} autoOpen={capOf(model.vals, 'capTokens') != null || (hl != null && more.includes(hl))}>
        {tokens}
        {shown('unpricedIn') && (
          <>
            <SetRow id="unpricedIn" title={labelOf('unpricedIn')} desc={i18next.t('settings:rowDesc.unpricedIn')} control={c.num('unpricedIn', { min: 0, max: 1000, prefix: '$', unit: rate })} />
            <SetRow id="unpricedOut" title={labelOf('unpricedOut')} desc={i18next.t('settings:rowDesc.unpricedOut')} control={c.num('unpricedOut', { min: 0, max: 1000, prefix: '$', unit: rate })} />
          </>
        )}
      </Fold>
    </SetSection>
  );
}

/** Today's use left of its cap's field: the amount, and against a set cap a quota bar ticked where the 80% reminder fires. */
function Used({ label, used, cap, text }: { label: string; used: number; cap: number | null; text: string }) {
  const f = cap ? used / cap : 0;
  return (
    <span className={styles.used} data-near={(cap != null && f >= 0.8) || undefined}>
      {cap != null && <LoadBar variant="port" fraction={f} label={label} thresholds={[0.8]} />}
      <span className="num" aria-label={`${label} ${text}`}>
        {text}
      </span>
    </span>
  );
}

function RunSection() {
  const { t } = useTranslation('settingsGroups');
  const { model, caps } = useSettings();
  const selected = String(model.value('kernel'));
  // Codex and Claude Code run only the installed CLI; the source choice is Pi's.
  const local = selected === 'codex' || selected === 'claude' || (selected === 'pi' && model.value('runsrc') === 'local');
  const exe = 'exe' in model.draft || selected === model.vals.kernel ? model.value('exe') : null;
  const exeRow = local && (
    <PathRow id="exe" desc={caps.nativeFilePicker ? t('kernel.exe.descAuto') : t('kernel.exe.descNoPicker')} value={String(exe || t('kernel.exe.auto'))} pick={(files) => files.pickFile({ purpose: 'runtime_executable' })} none={t('kernel.exe.noFile')} />
  );
  if (selected === 'pi') return <KernelPi>{exeRow}</KernelPi>;
  return (
    <SetSection title={t('engineSteps.run')} info={t('kernel.runInfo')}>
      {exeRow}
      <WorkspaceRow />
    </SetSection>
  );
}
