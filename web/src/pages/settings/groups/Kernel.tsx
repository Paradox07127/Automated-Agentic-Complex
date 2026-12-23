import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { formatTokens, type RuntimeInfo } from '../../../domain';
import i18next from '../../../i18n';
import { kernelBreak } from '../../../features/kernel';
import { usePlugins } from '../../../shell/plugins';
import { Btn, Fold, Missing, Pill, RadioDot, Select, Skel, StatusTag, Table, TableCell, TableHead, TableRow } from '../../../ui';
import { LoadBar } from '../../../ui/game';
import { saveRuntime, type AcpAgent } from '../api';
import { useControls } from '../controls';
import { SettingsCtx, useSettings } from '../ctx';
import { unreadText } from '../diag';
import { acctOptions, effortOptions, modelOptions, providerOptions, RUNSRC, RUNTIME_EFFORT, type ProviderProfile } from '../fields';
import { selectedKernel } from '../flip';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { Slab } from '../Slab';
import { runtimeError } from '../../../domain/runtimeError';
import { FixActions } from '../../../features/fix';
import { useKernelActions } from '../useKernelActions';
import { ApiKeyControl, keyNote } from './ApiKey';
import { AcpAgentSlab, useAcpAgents, type AcpState } from './KernelAcp';
import { KernelLoginRow } from './KernelLogin';
import { KernelPi, PathRow, WorkspaceRow } from './KernelPi';
import { BackgroundRow, useKernelModels, type KernelModels } from './KernelModels';
import { breakLabel, capOf, engineStop, INSTALL, KernelSteps, piAccount, providerName, signInWord, StepFold, stepOfRow, StepsCtx, stepStates, usable, useChainFix, type StepCell, type StepId } from './KernelSteps';
import { PiSections } from './Model';
import { AgentActSection } from './WebAccess';
import band from '../band.module.css';
import styles from '../groups.module.css';

export function KernelGroup() {
  const { t } = useTranslation(['settingsGroups', 'settings', 'common']);
  const { model, agentdOff, runtime } = useSettings();
  const plugins = usePlugins();
  const on = plugins.light_ai;
  const acp = useAcpAgents(agentdOff, on);
  const selected = selectedKernel(model, runtime);
  const pi = selected === 'pi';
  const mainKey = pi ? '' : selected === 'acp' ? `acp:${String(model.value('acpAgent') ?? '')}` : selected;
  const w = runtime?.wire;
  // agentd lists with the saved kernel's settings, so a change of them reads the lists again.
  const models = useKernelModels(on && runtime ? [mainKey, String(model.value('background') ?? '')] : [], [w?.backend, w?.acp_agent, w?.auth_source, w?.executable].join('\n'));
  const background = <BackgroundRow agents={acp.list?.agents ?? []} models={models} />;
  const sections = runtime && (
    <EngineSteps acp={acp} models={models}>
      <StepFold step="who">
        {!on && <div className={band.fold}>{t('kernel.offHint')}</div>}
        <OffReadOnly off={!on}>
          <KernelPick acp={acp} />
        </OffReadOnly>
      </StepFold>
      <OffReadOnly off={!on}>
        {pi ? <PiSections provider={<ProviderRow />} background={background} /> : <OtherSections acp={acp} background={background} mainKey={mainKey} models={models} />}
        <CapsSection />
        <RunSection />
      </OffReadOnly>
    </EngineSteps>
  );
  return (
    <>
      {sections}
      {!sections && on && !agentdOff && <Skel rows={6} label={t('kernel.readingState')} />}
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
  // Where agentd runs instead while the saved way to the account is signed out.
  const using = rt.wire.using;
  const nameOf = (id: string) => rt.runtimes.find((r) => r.id === id)?.name ?? id;
  const who = using ? nameOf(using.backend) : cur ? (cur.id === 'acp' && agent ? `${cur.name} │ ${agent}` : cur.name) : rt.selected;
  const wayName = (backend: string, auth: string) => t(backend === 'pi' ? 'engineSteps.way.pi' : auth === 'product_login' ? 'engineSteps.way.app' : 'engineSteps.way.cli', { name: nameOf(backend) });
  const signedInAs = rt.wire.auth_source === 'product_login' ? rt.wire.product_login.accounts[rt.selected]?.email : null;
  const gpt = models?.chatgpt;
  const gptActive = gpt?.profiles.find((p) => p.id === gpt.active && p.connected);
  const account = using ? [t('shared.signedIn'), using.email].filter(Boolean).join(' │ ')
    : savedPi
    ? models
      ? [providerName(models), models.provider === 'chatgpt' ? (gptActive?.email || t('engineSteps.provider.connected')) : models.provider === 'compatible' && vals.acct === 'local_no_auth' ? t('engineSteps.provider.keyless') : t('engineSteps.provider.keySaved')].join(' │ ')
      : t('shared.unread')
    : cur ? [signInWord(cur), signedInAs].filter(Boolean).join(' │ ') : '';
  const savedKey = rt.selected === 'acp' ? `acp:${String(rt.wire.acp_agent ?? '')}` : rt.selected;
  const mainModel = String(vals.mainModel ?? '');
  const modelValue = using && using.backend !== rt.selected ? (using.backend === 'pi' ? models?.backends.chatgpt?.model : rt.wire.models_by_backend[using.backend]) || t('shared.defaultModel')
    : savedPi
    ? String(vals.chatModel ?? '') || t('shared.defaultModel')
    : [modelOptions(kernelModels.lists[savedKey] ?? [], mainModel).find((o) => o.value === mainModel)?.label ?? mainModel,
        RUNTIME_EFFORT.find((o) => o.value === String(vals.mainEffort ?? ''))?.label].filter(Boolean).join(' │ ');
  const done: Record<StepId, string> = { who: [who, rt.wire.auto_selected && t('kernelCard.autoSelected')].filter(Boolean).join(' │ '), account, model: modelValue };
  const wait: Record<StepId, string> = { who: '', account: t('engineSteps.waitPrev'), model: t('engineSteps.waitAccount') };
  const unknown = !rt.ready && (!rt.error || !runtimeError(rt.error));
  const fixBtn = stop?.fix ? (
    <Btn size="sm" go onClick={() => goRow(stop.fix!.row)}>
      {stop.fix.label}
    </Btn>
  ) : stop && unknown && <FixActions code={rt.error ?? 'unknown'} ids={['copy_diagnostics']} />;
  const cells: StepCell[] = (['who', 'account', 'model'] as const).map((id) => {
    const state = states[id];
    if (state === 'stop') return { id, state, value: stop!.reason, ...(id === 'account' && chain ? chain : { acts: fixBtn }) };
    if (state === 'wait') return { id, state, value: wait[id] };
    const test = id === 'model' && savedPi && (
      <Btn size="sm" variant="link" onClick={() => goRow('mtest')}>
        {t('shared.testConnection')}
      </Btn>
    );
    const why = id === 'account' && using && t('engineSteps.using', { saved: wayName(rt.selected, rt.wire.auth_source), now: wayName(using.backend, using.auth_source) });
    return { id, state, value: done[id], ...(test && { acts: test }), ...(why && { why }) };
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
  const pi = selected === 'pi';
  // An ACP agent and Claude Code have their own sign-in alone.
  const ownLogin = selected === 'claude' || (selected === 'acp' && model.value('acpAgent') !== 'deepseek-harness');
  const ANCHOR: Record<StepId, string> = { who: 'kernel', account: pi ? 'svc' : ownLogin ? 'kernelLogin' : 'acct', model: pi ? 'chatModel' : 'mainModel' };
  const steps = {
    open: (s: StepId) => toggled[s] ?? states[s] === 'stop',
    toggle: (s: StepId, o: boolean) => setToggled((x) => ({ ...x, [s]: o })),
  };
  return (
    <StepsCtx.Provider value={steps}>
      <KernelSteps cells={cells} anchor={(s) => ANCHOR[s]} onOpen={(s) => steps.toggle(s, true)} />
      {children}
    </StepsCtx.Provider>
  );
}

function OffReadOnly({ off, children }: { off: boolean; children: ReactNode }) {
  const { t } = useTranslation('settingsGroups');
  const ctx = useSettings();
  return off ? <SettingsCtx.Provider value={{ ...ctx, ro: true, roReason: t('kernel.offHint') }}>{children}</SettingsCtx.Provider> : children;
}

function KernelPick({ acp }: { acp: AcpState }) {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, runtime, agentdOff, runtimeChecking, models } = useSettings();
  const k = useKernelActions();
  // Pi's account as step ② judges it, picked or not; agentd judges a runtime provider of Pi's own.
  const piStop = models && !runtime!.wire.provider ? piAccount(models, model.vals) : null;
  // The engine picked and not saved yet: on its way, or ACP until its agent is picked.
  const [held, setHeld] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const selected = held ?? String(model.value('kernel'));
  const list = runtime!.runtimes;
  const switchTo = async (id: string, agent?: AcpAgent) => {
    if (saving) return;
    setHeld(id);
    setSaving(true);
    await k.onSwitch(id, agent?.name ?? list.find((x) => x.id === id)?.name ?? id, agent && { acpAgent: agent.id, acpLauncher: agent.source });
    setSaving(false);
    setHeld(null);
  };
  const scanning = i18next.t('settings:runtimeError.runtime_discovery_pending');
  // Why a usable kernel other than the saved one, whose state the steps above tell, is not ready; null when it is.
  const notReady = (r: RuntimeInfo): string | null => {
    if (r.id === 'acp' && !model.value('acpAgent')) return t('kernel.pickAcpFirst');
    if (r.id === 'pi' && piStop) return piStop.reason;
    const bi = kernelBreak(r);
    return bi < 0 ? null : (breakLabel(bi) ?? t('kernel.status.notReady'));
  };
  const pick = (id: string) => {
    const r = list.find((x) => x.id === id);
    if (ro || saving || !r || id === selected) return;
    if (!usable(r)) return;
    if (id === model.vals.kernel) setHeld(null);
    // agentd takes ACP only with an agent.
    else if (id === 'acp' && !model.vals.acpAgent) {
      setHeld(id);
      void acp.reload();
    }
    else void switchTo(id);
  };
  return (
    <>
      <Slab
        id="kernel"
        label={labelOf('kernel')}
        right={
          <Btn loading={runtimeChecking} disabled={agentdOff} disabledReason={t('shared.agentdOff')} onClick={() => void k.recheck(list.find((r) => r.id === runtime!.selected)?.name ?? '', runtime!.selected)}>
            {t('shared.recheck')}
          </Btn>
        }
      >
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
              <TableCell head>{t('shared.table.status')}</TableCell>
            </TableHead>
          }
        >
          {list.map((r) => {
            const on = selected === r.id;
            const why = notReady(r);
            const status = r.pending ? scanning : !usable(r) ? t('kernel.status.unavailable') : (why ?? t('kernel.status.ready'));
            return (
              <TableRow key={r.id} id={r.id}>
                <TableCell>
                  <RadioDot size="sm" checked={on} label={r.name} disabled={ro || !usable(r)} />
                </TableCell>
                <TableCell>{r.name}</TableCell>
                <TableCell mono>{r.version ?? <Missing why={r.path ? 'unsupported' : 'na'} />}</TableCell>
                <TableCell>
                  {r.path ? (RUNSRC.find((o) => o.value === r.runtime_source)?.label ?? <Missing why="unsupported" />) : r.id === 'acp' ? <Missing why="na" /> : r.id === 'pi' && usable(r) ? t('shared.builtIn') : r.pending ? scanning : t('kernel.notDetected')}
                </TableCell>
                <TableCell>
                  {r.id === runtime!.selected ? <StatusTag state="idle" label={t('chatgpt.inUse')} /> : <StatusTag wrap state={usable(r) && why == null ? 'ok' : r.pending ? 'idle' : 'broken'} label={status} />}
                </TableCell>
              </TableRow>
            );
          })}
        </Table>
        {list.map((r) => {
          const cmd = r.reason === 'runtime_missing' && r.id !== runtime!.selected ? INSTALL[r.id] : undefined;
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
              </div>
            </div>
          );
        })}
        <Supports />
        {runtime!.busy && <p className={styles.note}>{t('kernelCard.busy')}</p>}
      </Slab>
      {selected === 'acp' && <AcpAgentSlab acp={acp} busy={saving} onSwitch={switchTo} />}
    </>
  );
}

/** What the saved kernel can do as agentd reports it (`capabilities.features`): wired ones as chips, lit while switched on. */
const FEATURE = [
  'domain_tools',
  'memory_write_and_journal',
  'automatic_memory_observation_proactive',
  'goal_and_job_interaction',
  'parallel_background_tasks',
  'clarification_and_approval',
  'native_shell',
  'native_resume',
  'native_computer_use',
] as const;

function Supports() {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, runtime, goRow } = useSettings();
  const features = (runtime!.wire.capabilities as { features?: Record<string, { implemented?: boolean; enabled?: boolean }> } | undefined)?.features ?? {};
  const computerUse = model.value('plugins.computer_use') === true;
  const shown = FEATURE.filter((key) => features[key]?.implemented);
  return (
    <Fold id="kernel.supports" label={t('kernelCard.supports')} count={shown.length + 1}>
      <div className={styles.can} role="list" aria-label={t('kernelCard.supports')}>
        {shown.map((key) => (
          <span key={key} role="listitem">
            <Pill dashed={features[key]?.enabled === false}>{t(`kernelCard.feature.${key}`)}</Pill>
          </span>
        ))}
        {Object.keys(features).length === 0 && <span className={styles.t3}>{t('kernelCard.noFeatures')}</span>}
        <span role="listitem">
          <Pill size="lg" dashed={!computerUse}>
            {labelOf('plugins.computer_use')}
            {!computerUse && <Btn variant="link" onClick={() => goRow('plugins.computer_use')}>{t('common:actions.turnOnInSettings')}</Btn>}
          </Pill>
        </span>
      </div>
    </Fold>
  );
}

function OtherSections({ acp, background, mainKey, models: kernelModels }: { acp: AcpState; background: ReactNode; mainKey: string; models: KernelModels }) {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, agentdOff, runtime, models, reload } = useSettings();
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
  const loginShown = runtime!.selected === selected &&
    (dsh ? runtime!.wire.auth_source === 'existing_login' : isAcp ? !!savedAgent : runtime!.wire.auth_source !== 'api_key');
  // agentd signs the app's own account in and out only while it is the one picked; the CLI's sign-in still runs until that works.
  const appLogin = !isAcp && runtime!.wire.auth_source === 'existing_login' ? () => saveRuntime({ auth_source: 'product_login' }).then(() => reload('runtime')) : undefined;
  const acctShown = selected === 'codex' || dsh;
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
              keyed ? t(dsh ? 'kernel.acct.dshKey' : 'kernel.acct.api_key') : t(dsh ? 'kernel.acct.dshLogin' : 'kernel.acct.own')
            }
            info={dsh ? undefined : t('kernel.acct.info')}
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
        {loginShown && <KernelLoginRow backend={dsh ? 'deepseek' : selected} methods={dsh ? [] : savedMethods} before={appLogin} note={isAcp ? undefined : t('kernelLogin.note')} />}
        {!ownLogin && <ProviderRow />}
        {isAcp && !acctShown && !loginShown && <p className={styles.note}>{t('kernel.acpOwnLogin')}</p>}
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
        {background}
      </StepFold>
    </>
  );
}

function ProviderRow() {
  const { model, ro, agentdOff, runtime } = useSettings();
  const profiles = (runtime!.wire as { provider_profiles?: ProviderProfile[] }).provider_profiles ?? [];
  const pick = (x: string) => {
    const need = profiles.find((p) => p.id === x)?.auth_source;
    // The default account hides the runtime model row; a model left there would still override the connection's.
    model.set('provider', x, { ...(need && { acct: need }), ...(x === '' && model.value('kernel') === 'pi' && { mainModel: '' }) });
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
  const { model, diag } = useSettings();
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
  return (
    <SetSection title={t('engineSteps.costSection')}>
      {usd}
      {tokens}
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
  const { model } = useSettings();
  const selected = String(model.value('kernel'));
  // Codex and Claude Code run only the installed CLI; the source choice is Pi's.
  const local = selected === 'codex' || selected === 'claude' || (selected === 'pi' && model.value('runsrc') === 'local');
  const exeRow = local && (
    <PathRow id="exe" desc={t('kernel.exe.descAuto')} value={String(model.value('exe') || t('kernel.exe.auto'))} pick={(files) => files.pickFile({ purpose: 'runtime_executable' })} none={t('kernel.exe.noFile')} />
  );
  if (selected === 'pi') return <KernelPi>{exeRow}</KernelPi>;
  return (
    <SetSection title={t('engineSteps.run')}>
      {exeRow}
      <WorkspaceRow />
    </SetSection>
  );
}
