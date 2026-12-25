import { useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { formatTokens, type RuntimeInfo } from '../../../domain';
import i18next from '../../../i18n';
import { kernelBreak } from '../../../features/kernel';
import { usePlugins } from '../../../shell/plugins';
import { openHelp } from '../../../features/help/open';
import { Btn, Fold, RadioDot, Select, Skel } from '../../../ui';
import { LoadBar } from '../../../ui/game';
import { useControls } from '../controls';
import { SettingsCtx, useSettings } from '../ctx';
import { unreadText } from '../diag';
import { effortOptions, modelOptions, providerOptions, type ProviderProfile } from '../fields';
import { selectedKernel } from '../flip';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { runtimeError } from '../../../domain/runtimeError';
import { FixActions } from '../../../features/fix';
import { useKernelActions } from '../useKernelActions';
import { ApiKeyControl, keyNote } from './ApiKey';
import { useAcpAgents, type AcpState } from './acpAgents';
import { EngineLogo } from './EngineLogo';
import { KernelLoginRow } from './KernelLogin';
import { KernelPi, PathRow, WorkspaceRow } from './KernelPi';
import { BackgroundRow, useKernelModels, type KernelModels } from './KernelModels';
import { breakLabel, capOf, CommandKeys, engineStop, MORE_ENGINES, piAccount, usable, usingText, useChainFix } from './EngineState';
import { ModelTestRow, PiSections } from './Model';
import { AgentActSection } from './WebAccess';
import band from '../band.module.css';
import engine from './Engine.module.css';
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
  const background = <BackgroundRow agents={acp.list ?? []} models={models} />;
  const sections = runtime && (
    <>
      {!on && <div className={band.fold}>{t('kernel.offHint')}</div>}
      <OffReadOnly off={!on}>
        <EnginePick acp={acp} />
        {pi ? <PiSections provider={<ProviderRow />} background={background} /> : <OtherSections acp={acp} background={background} mainKey={mainKey} models={models} />}
        <CapsSection />
        <RunSection />
      </OffReadOnly>
    </>
  );
  return (
    <>
      {sections}
      {!sections && on && !agentdOff && <Skel rows={6} label={t('kernel.readingState')} />}
      <AgentActSection />
    </>
  );
}

function OffReadOnly({ off, children }: { off: boolean; children: ReactNode }) {
  const { t } = useTranslation('settingsGroups');
  const ctx = useSettings();
  return off ? <SettingsCtx.Provider value={{ ...ctx, ro: true, roReason: t('kernel.offHint') }}>{children}</SettingsCtx.Provider> : children;
}

/** One engine at a time: Pi inside the app, Codex, Claude Code, and each ACP agent found on this computer. */
interface Engine {
  key: string;
  id: string;
  agent?: string;
  name: string;
  version: string | null;
  line: string;
  /** Why it is not ready, null when it is. */
  word: string | null;
  /** agentd would not start it. */
  off: boolean;
}

function EnginePick({ acp }: { acp: AcpState }) {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, runtime, agentdOff, runtimeChecking, models } = useSettings();
  const k = useKernelActions();
  const rt = runtime!;
  // Pi's account, picked or not; agentd judges a runtime provider of Pi's own.
  const piStop = models && !rt.wire.provider ? piAccount(models, model.vals) : null;
  const [held, setHeld] = useState<string | null>(null);
  /** A program not installed, whose install command shows. */
  const [wanted, setWanted] = useState<string | null>(null);
  const keyOf = (id: string, agent: unknown) => (id === 'acp' ? `acp:${String(agent ?? '')}` : id);
  const selected = held ?? keyOf(String(model.value('kernel')), model.value('acpAgent'));
  const word = (r: RuntimeInfo) => {
    if (r.pending) return i18next.t('settings:runtimeError.runtime_discovery_pending');
    if (r.reason === 'runtime_missing') return t('engine.missing');
    if (!usable(r)) return t('kernel.status.unavailable');
    if (r.id === 'pi') return piStop && t('engine.provider.notConnected');
    const bi = kernelBreak(r);
    return bi < 0 ? null : (breakLabel(bi) ?? t('kernel.status.notReady'));
  };
  const agents = acp.list ?? [];
  const savedAgent = rt.wire.backend === 'acp' && rt.wire.acp_agent;
  const engines: Engine[] = [
    ...rt.runtimes.filter((r) => r.id !== 'acp').sort((a, b) => Number(b.id === 'pi') - Number(a.id === 'pi')).map((r) => ({ key: r.id, id: r.id, name: r.name, version: r.version, line: t(`engine.line.${r.id as 'pi' | 'codex' | 'claude'}`), word: word(r), off: !usable(r) })),
    ...agents.map((a) => ({ key: `acp:${a.id}`, id: 'acp', agent: a.id, name: a.name, version: a.version, line: t('engine.line.acp'), word: !a.found ? t('kernelAcp.gone') : a.probe && !a.probe.ok ? breakLabel(2)! : null, off: !a.found })),
    // The saved agent shows before the list is read.
    ...(savedAgent && !agents.some((a) => a.id === savedAgent) ? [{ key: `acp:${savedAgent}`, id: 'acp', agent: savedAgent, name: savedAgent, version: null, line: t('engine.line.acp'), word: null, off: false }] : []),
  ];
  const pick = async (e: Engine) => {
    // One agentd picked by itself is saved only by this click.
    const auto = rt.wire.auto_selected;
    if (ro || held || (e.key === selected && !auto)) return;
    if (e.off) return setWanted(e.key === wanted ? null : e.key);
    setWanted(null);
    setHeld(e.key);
    await k.onSwitch(e.id, e.name, e.agent ? { acpAgent: e.agent } : undefined);
    setHeld(null);
  };
  const cur = engines.find((e) => e.key === selected);
  const recheck = () => {
    void k.recheck(cur?.name ?? '', rt.selected);
    void acp.refresh();
  };
  // Rows of three or four, the last one filled.
  const columns = engines.length <= 4 ? engines.length : engines.length % 4 === 0 || engines.length % 4 === 3 ? 4 : 3;
  const firstAgent = engines.find((e) => e.agent)?.key;
  /** Where a link to the ACP agents lands: the first of them, else how to install one. */
  const agentRow = { id: 'set-acpAgent', 'data-row': 'acpAgent', 'data-nav-target': 'set-acpAgent' };
  return (
    <SetSection
      title={labelOf('kernel')}
      info={t('engine.info')}
      right={
        <>
          <span {...(!firstAgent && agentRow)}>
            <Btn variant="link" onClick={() => openHelp({ entryId: 'other-kernels' })}>
              {t('kernelAcp.howTo')}
            </Btn>
          </span>
          <Btn size="sm" loading={runtimeChecking || acp.probing} disabled={agentdOff} disabledReason={t('shared.agentdOff')} onClick={recheck}>
            {t('shared.recheck')}
          </Btn>
        </>
      }
    >
      <div id="set-kcur" data-row="kcur" data-nav-target="set-kcur">
        <div id="set-kernel" data-row="kernel" data-nav-target="set-kernel" className={engine.engines} style={{ '--columns': columns } as CSSProperties} role="radiogroup" aria-label={labelOf('kernel')}>
          {engines.map((e) => (
            <button
              key={e.key}
              type="button"
              role="radio"
              className={engine.engine}
              aria-checked={e.key === selected}
              aria-disabled={ro || undefined}
              data-missing={e.off || undefined}
              {...(e.key === firstAgent && agentRow)}
              onClick={() => void pick(e)}
            >
              <EngineLogo id={e.agent ?? e.id} name={e.name} />
              <span className={engine.word}>{e.key === selected ? rt.wire.auto_selected && t('kernelCard.autoSelected') : e.word}</span>
              <i className={engine.ring} aria-hidden="true" />
              <b>
                {e.name}
                {e.version && <span className={engine.ver}>{e.version}</span>}
              </b>
              <small>{e.line}</small>
            </button>
          ))}
        </div>
        {acp.error && <p className={engine.note}>{t('kernelAcp.readFailed', { error: acp.error })}</p>}
        <EngineNote wanted={wanted} />
      </div>
      {acp.list && (
        <div className={engine.more}>
          <MoreEngines found={acp.list.filter((a) => a.found).map((a) => a.id)} />
        </div>
      )}
      {rt.busy && <p className={engine.note}>{t('kernelCard.busy')}</p>}
    </SetSection>
  );
}

/** The common agents this computer does not have, each with the command that installs it. */
function MoreEngines({ found }: { found: string[] }) {
  const { t } = useTranslation('settingsGroups');
  const rest = MORE_ENGINES.filter((e) => !found.includes(e.id));
  if (rest.length === 0) return null;
  return (
    <Fold id="kernel.more" label={t('kernelAcp.more')} count={rest.length} info={t('kernelAcp.moreInfo')}>
      {rest.map(({ id, name, cmd }) => (
        <SetRow
          key={id}
          id={`more-${id}`}
          title={name}
          lead={<EngineLogo id={id} name={name} />}
          control={
            <>
              <code className={engine.cmd}>{cmd}</code>
              <CommandKeys cmd={cmd} />
            </>
          }
        />
      ))}
    </Fold>
  );
}

/** What keeps her from answering and what to do, or the sign-in that stands in; for `wanted`, how to install it. */
function EngineNote({ wanted }: { wanted: string | null }) {
  const { model, runtime, models, goRow } = useSettings();
  const rt = runtime!;
  const at = wanted ?? rt.selected;
  const chain = useChainFix(at === 'pi' ? undefined : rt.runtimes.find((r) => r.id === at));
  const stop = engineStop(model.vals, rt, models);
  const { using } = rt.wire.routes.chat;
  const unknown = !rt.ready && (!rt.error || !runtimeError(rt.error));
  const said = wanted ? null : (stop?.reason ?? (using && usingText(rt, rt.wire, using)));
  if (!said && !(wanted && chain)) return null;
  return (
    <div className={engine.note} data-stop={(!wanted && stop != null) || undefined} role="status">
      <div>
        {said}
        {chain && (wanted || stop) && <div>{chain.why}</div>}
      </div>
      <span className={engine.acts}>
        {chain && (wanted || stop) ? (
          chain.acts
        ) : stop?.fix ? (
          <Btn size="sm" go onClick={() => goRow(stop.fix!.row)}>
            {stop.fix.label}
          </Btn>
        ) : (
          stop && unknown && <FixActions code={rt.error ?? 'unknown'} ids={['copy_diagnostics']} />
        )}
      </span>
    </div>
  );
}

function OtherSections({ acp, background, mainKey, models: kernelModels }: { acp: AcpState; background: ReactNode; mainKey: string; models: KernelModels }) {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, agentdOff, runtime, models } = useSettings();
  const c = useControls();
  const selected = String(model.value('kernel'));
  const isAcp = selected === 'acp';
  const savedAgent = runtime!.wire.acp_agent;
  // DeepSeek Harness has no ACP sign-in: its own choice of the DeepSeek account or the app's DeepSeek key.
  const dsh = isAcp && model.value('acpAgent') === 'deepseek-harness';
  // A method that takes an API key or a gateway needs input this page does not collect.
  const savedMethods = (acp.list?.find((a) => a.id === savedAgent)?.probe?.auth_methods ?? []).filter(
    (m) => !m._meta || !('api-key' in m._meta || 'gateway' in m._meta),
  );
  const loginShown = runtime!.selected === selected &&
    (dsh ? runtime!.wire.auth_source === 'existing_login' : isAcp ? !!savedAgent : runtime!.wire.auth_source !== 'api_key');
  // Two ways to pay: the account's own plan, or an API key.
  const acctShown = selected === 'codex' || dsh;
  const keyed = acctShown && model.value('acct') === 'api_key';
  const keyProvider = dsh ? 'deepseek' : 'openai';
  const list = kernelModels.lists[mainKey] ?? null;
  const mainModel = String(model.value('mainModel') ?? '');
  const cur = runtime!.runtimes.find((r) => r.id === selected);
  const name = isAcp ? (acp.list?.find((a) => a.id === savedAgent)?.name ?? String(savedAgent ?? '')) : (cur?.name ?? selected);
  const app = runtime!.wire.auth_source === 'product_login' ? runtime!.wire.product_login.accounts[selected] : undefined;
  // Whichever sign-in works is the one used.
  const { using } = runtime!.wire.routes.chat;
  const signedIn = using ? true : app ? app.signed_in : isAcp ? null : cur?.authenticated;
  const ownProvider = !using && !app && runtime!.wire.selected_runtime?.auth_method === 'own_provider';
  const plan = using || app?.signed_in || ['chatgpt', 'claude.ai'].includes(runtime!.wire.selected_runtime?.auth_method ?? '');
  const status = ownProvider ? t('engine.pay.ownProvider', { name }) : [signedIn != null && (signedIn ? t('shared.signedIn') : breakLabel(2)), using ? using.email : app?.email, signedIn && plan && t('engine.pay.plan')].filter(Boolean).join(' │ ');
  const dot = (value: string, title: string) => <RadioDot checked={(value === 'api_key') === keyed} label={title} disabled={ro} onSelect={() => void model.set('acct', value)} />;
  // A sign-in made in the app and Codex with an API key run in a profile of the app's.
  const way = using ?? runtime!.wire;
  const ownSetupOff = runtime!.selected === selected && (way.auth_source === 'product_login' || (way.backend === 'codex' && way.auth_source === 'api_key'));
  const account = i18next.t(dsh ? 'settings:fields.acct.deepseekLogin' : 'settings:fields.acct.chatgpt');
  const api = dsh ? 'DeepSeek API' : 'OpenAI API';
  const login = loginShown && (
    <KernelLoginRow
      backend={dsh ? 'deepseek' : selected}
      methods={dsh ? [] : savedMethods}
      note={isAcp ? undefined : t('kernelLogin.note')}
      status={status}
      elsewhere={signedIn === true}
      {...(acctShown && { title: account, info: dsh ? undefined : t('kernel.acct.info'), end: dot('existing_login', account) })}
    />
  );
  return (
    <>
      <SetSection title={t('engine.account', { name })}>
        {acctShown ? (
          <div id="set-acct" data-row="acct" data-nav-target="set-acct" role="radiogroup" aria-label={labelOf('acct')}>
            {login || <SetRow id="acctOwn" title={account} desc={t(dsh ? 'kernel.acct.dshLogin' : 'kernel.acct.own')} info={dsh ? undefined : t('kernel.acct.info')} control={dot('existing_login', account)} />}
            <SetRow
              id="acctKey"
              title={api}
              desc={t(dsh ? 'kernel.acct.dshKey' : 'kernel.acct.api_key')}
              control={
                <>
                  <span className={engine.word}>{[models?.backends[keyProvider]?.has_key && t('engine.provider.keySaved'), t('engine.pay.use')].filter(Boolean).join(' │ ')}</span>
                  {dot('api_key', api)}
                </>
              }
            />
            {keyed && (
              <div className={engine.own}>
                <SetRow id="apikey" title={labelOf('apikey')} desc={keyNote(models, keyProvider)} control={<ApiKeyControl key={keyProvider} provider={keyProvider} />} />
              </div>
            )}
          </div>
        ) : (
          login || <p className={styles.note}>{t('kernel.acpOwnLogin')}</p>
        )}
        {ownSetupOff && <p className={styles.note}>{t('kernel.acct.ownSetupOff', { name })}</p>}
      </SetSection>
      <SetSection title={t('engine.model')}>
        <SetRow
          id="mainModel"
          title={labelOf('mainModel')}
          desc={list ? i18next.t('settings:rowDesc.mainModel') : kernelModels.failed[mainKey] ? t('shared.modelsFetchFailed', { error: kernelModels.failed[mainKey] }) : t('kernel.mainModelDesc')}
          control={
            <>
              {list ? c.select('mainModel', modelOptions(list, mainModel)) : c.text('mainModel', labelOf('mainModel'), t('shared.modelId'))}
              <Btn size="sm" loading={kernelModels.refreshing === mainKey} disabled={ro || agentdOff} disabledReason={agentdOff ? t('shared.agentdOff') : t('shared.cantOperate')} onClick={() => kernelModels.refresh(mainKey)}>
                {t('shared.refreshList')}
              </Btn>
            </>
          }
        />
        <SetRow id="mainEffort" title={labelOf('mainEffort')} desc={i18next.t('settings:rowDesc.mainEffort')} info={t('kernel.effortInfo')} control={c.select('mainEffort', effortOptions(list, mainModel, String(model.value('mainEffort') ?? '')))} />
        <ModelTestRow />
        {background}
      </SetSection>
    </>
  );
}

function ProviderRow() {
  const { model, ro, agentdOff, runtime } = useSettings();
  const profiles = (runtime!.wire as { provider_profiles?: ProviderProfile[] }).provider_profiles ?? [];
  const pick = (x: string) => {
    const need = profiles.find((p) => p.id === x)?.auth_source;
    // The default account hides the runtime model row; a model left there would still override the connection's.
    model.set('provider', x, { ...(need && { acct: need }), ...(x === '' && { mainModel: '' }) });
  };
  return (
    <SetRow
      id="provider"
      title={labelOf('provider')}
      desc={i18next.t('settings:rowDesc.provider')}
      control={<Select label={labelOf('provider')} value={String(model.value('provider') ?? '')} options={providerOptions(profiles)} disabled={ro || agentdOff} onChange={pick} />}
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
    <SetSection title={t('engine.costSection')}>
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
    <SetSection title={t('engine.run')}>
      {exeRow}
      <WorkspaceRow />
    </SetSection>
  );
}
