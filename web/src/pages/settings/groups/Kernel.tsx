import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { formatTokens, type RuntimeInfo } from '../../../domain';
import i18next from '../../../i18n';
import { KernelChain, kernelBreak } from '../../../features/kernel';
import { usePlugins } from '../../../shell/plugins';
import { Btn, Fold, Missing, RadioDot, Select, Skel, StatusTag, Switch, Table, TableCell, TableHead, TableRow } from '../../../ui';
import { LoadBar } from '../../../ui/game';
import { failure } from '../api';
import { useControls } from '../controls';
import { SettingsCtx, useSettings } from '../ctx';
import { acctOptions, effortOptions, KERNEL_LABEL, modelOptions, providerOptions, ROUTES, routeIds, RUNSRC, type ProviderProfile, type Vals } from '../fields';
import { labelOf, useRowShown } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { Slab } from '../Slab';
import { useKernelActions } from '../useKernelActions';
import { ApiKeyControl, keyNote } from './ApiKey';
import { AcpAgentSlab, useAcpAgents, type AcpState } from './KernelAcp';
import { breakLabel, KernelCard, readyOf, usable } from './KernelCard';
import { KernelLoginRow } from './KernelLogin';
import { KernelPi, WorkspaceRow } from './KernelPi';
import { KernelRoutes, useKernelModels, type KernelModels } from './KernelRoutes';
import { PiSections } from './Model';
import band from '../band.module.css';
import styles from '../groups.module.css';

const LIGHT = 'plugins.light_ai';
const OTHERS = 'plugins.harness_bridge';

/**
 * 内核: 选择内核 (the 「AI 对话」 switch, the current kernel and the picker), then only what the picked kernel uses: 账号, 模型
 * and its run options. Rows of agentd's runtime settings are drafts applied with the bottom bar.
 */
export function KernelGroup() {
  const { t } = useTranslation('settingsGroups');
  const { model, agentdOff, runtime } = useSettings();
  const plugins = usePlugins();
  const shown = useRowShown();
  const acp = useAcpAgents(agentdOff, plugins.harness_bridge || model.value(OTHERS) === true);
  const selected = String(model.value('kernel') ?? runtime?.selected ?? 'pi');
  const pi = selected === 'pi';
  // Pi runs on light_ai alone; every other kernel needs harness_bridge too (agentd integration.py available_backends). A gated
  // pick drafts harness_bridge on.
  const on = plugins.light_ai && (pi || plugins.harness_bridge || model.value(OTHERS) === true);
  const mainKey = pi ? '' : selected === 'acp' ? `acp:${String(model.value('acpAgent') ?? '')}` : selected;
  const routeKeys = shown('routes') ? ROUTES.map((p) => String(model.value(routeIds(p).kernel) ?? '')) : [];
  const w = runtime?.wire;
  // agentd lists with the saved kernel's settings, so applying them reads the lists again.
  const models = useKernelModels(on && runtime ? [mainKey, ...routeKeys] : [], [w?.backend, w?.acp_agent, w?.auth_source, w?.executable].join('\n'));
  const routes = shown('routes') && <KernelRoutes agents={acp.list?.agents ?? []} models={models} />;
  return (
    <>
      <SetSection title={t('kernel.pickSection')} info={t('kernel.pickInfo')}>
        <AiRow pi={pi} />
        {!on && <div className={band.fold}>{t('kernel.offHint')}</div>}
        {runtime ? (
          <OffReadOnly off={!on}>
            <KernelPick acp={acp} />
          </OffReadOnly>
        ) : (
          on && <Skel rows={6} label={t('kernel.readingState')} />
        )}
      </SetSection>
      {runtime && (
        <OffReadOnly off={!on}>
          {pi ? <PiSections provider={<ProviderRow />} routes={routes} /> : <OtherSections acp={acp} routes={routes} mainKey={mainKey} models={models} />}
          <RunSection />
          <CapsSection />
        </OffReadOnly>
      )}
    </>
  );
}

/** While 「AI 对话」 is off its rows stay, read-only, under the line that says so. */
function OffReadOnly({ off, children }: { off: boolean; children: ReactNode }) {
  const { t } = useTranslation('settingsGroups');
  const ctx = useSettings();
  return off ? <SettingsCtx.Provider value={{ ...ctx, ro: true, roReason: t('kernel.offHint') }}>{children}</SettingsCtx.Provider> : children;
}

/** 「AI 对话」: light_ai for Pi, and harness_bridge with it for another kernel; off turns both off. Saved at once with undo. */
function AiRow({ pi }: { pi: boolean }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, native } = useSettings();
  const light = model.value(LIGHT) === true;
  const checked = light && (pi || model.value(OTHERS) === true);
  const setOn = (next: boolean) => {
    const want: Vals = next ? { [LIGHT]: true, ...(pi ? {} : { [OTHERS]: true }) } : { [LIGHT]: false, [OTHERS]: false };
    const changes = Object.fromEntries(Object.entries(want).filter(([id, v]) => model.vals[id] !== v));
    if (Object.keys(changes).length === 0) return;
    const old = Object.fromEntries(Object.keys(changes).map((id) => [id, model.vals[id] ?? null]));
    const what = labelOf(LIGHT);
    void model.save(changes, what).then((ok) => ok && model.notify({ message: t('shared.changed', { label: what }), action: { label: t('common:actions.undo'), onClick: () => void model.save(old, what) } }));
  };
  return (
    <SetRow
      id={LIGHT}
      title={labelOf(LIGHT)}
      desc={checked ? t('kernel.ai.descOn') : t('kernel.ai.descOff')}
      info={t('kernel.ai.info')}
      control={<Switch checked={checked} label={labelOf(LIGHT)} disabled={!native} disabledReason={t('kernel.ai.notRead')} onChange={setOn} />}
    />
  );
}

/** The current kernel's card, the kernel table (a pick is a draft) folded under 更换内核 while the current one is ready, and, for ACP,
 *  the agent table. */
function KernelPick({ acp }: { acp: AcpState }) {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, runtime, item } = useSettings();
  const k = useKernelActions();
  const selected = String(model.value('kernel'));
  const list = runtime!.runtimes;
  const cur = list.find((r) => r.id === model.vals.kernel) ?? list.find((r) => r.id === runtime!.selected) ?? list[0];
  const altOf = (r: RuntimeInfo) => (readyOf(r) ? null : (list.find((x) => x.id !== r.id && usable(x) && readyOf(x)) ?? null));
  // The current kernel's chain is already on its card; a picked one that is not ready shows its own under the table.
  const picked = list.find((r) => r.id === selected && r.id !== cur?.id && !readyOf(r)) ?? null;
  const switchTo = (id: string) => void k.onSwitch(id, list.find((x) => x.id === id)?.name ?? id);
  // As the card judges it: agentd's word for the saved kernel, its discovery row for one just picked.
  const curReady = cur ? (cur.id === runtime!.selected ? runtime!.ready : readyOf(cur)) : false;
  const othersOn = model.value(OTHERS) === true;
  // A kernel agentd turned away for its plug-in: picking it also drafts the plug-in on, applied with the kernel; it runs after
  // the backend restart.
  const gated = (r: RuntimeInfo) => !usable(r) && r.reason === 'plugin_off' && r.id !== 'pi';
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
                const bi = kernelBreak(r);
                const status = gated(r) ? (othersOn ? t('kernel.status.restartToUse') : t('kernel.status.offWillEnable')) : !usable(r) ? t('kernel.status.unavailable') : bi < 0 ? t('kernel.status.ready') : (breakLabel(bi) ?? t('kernel.status.notReady'));
                return (
                  <TableRow key={r.id} id={r.id}>
                    <TableCell>
                      <RadioDot size="sm" checked={on} label={r.name} disabled={ro || (!usable(r) && !gated(r))} />
                    </TableCell>
                    <TableCell>{r.name}</TableCell>
                    <TableCell mono>{r.version ?? <Missing why={r.path ? 'unsupported' : 'na'} />}</TableCell>
                    <TableCell>
                      {r.path ? (RUNSRC.find((o) => o.value === r.runtime_source)?.label ?? <Missing why="unsupported" />) : r.id === 'acp' ? <Missing why="na" /> : r.id === 'pi' && usable(r) ? t('shared.builtIn') : t('kernel.notDetected')}
                    </TableCell>
                    <TableCell>{r.id === 'acp' ? <Missing why="na" /> : r.authenticated == null ? t('kernel.noLogin') : r.path ? (r.authenticated ? t('shared.signedIn') : t('shared.notSignedIn')) : <Missing why="na" />}</TableCell>
                    <TableCell>
                      <StatusTag state={usable(r) && bi < 0 ? 'ok' : gated(r) ? 'idle' : 'broken'} label={status} />
                      {model.draft.kernel === r.id && <span className={styles.att}> {t('shared.notApplied')}</span>}
                    </TableCell>
                  </TableRow>
                );
              })}
            </Table>
            {picked && <KernelChain runtime={picked} alternative={altOf(picked)} onCopy={k.onCopy} onRunInTerminal={k.onRunInTerminal} onSwitch={switchTo} />}
          </Slab>
        </Fold>
      </div>
      {selected === 'acp' && <AcpAgentSlab acp={acp} onSwitch={switchTo} />}
    </>
  );
}

/** Codex, Claude Code or ACP: 账号 (its account source, key or sign-in), then 模型, its main model. */
function OtherSections({ acp, routes, mainKey, models: kernelModels }: { acp: AcpState; routes: ReactNode; mainKey: string; models: KernelModels }) {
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
  const label = KERNEL_LABEL[selected] ?? selected;
  const list = kernelModels.lists[mainKey] ?? null;
  const mainModel = String(model.value('mainModel') ?? '');
  return (
    <>
      <SetSection title={t('shared.accountOf', { kernel: label })}>
        {acctShown && (
          <SetRow
            id="acct"
            title={labelOf('acct')}
            desc={
              dsh
                ? model.value('acct') === 'api_key'
                  ? t('kernel.acct.dshKey')
                  : t('kernel.acct.dshLogin')
                : model.value('acct') === 'api_key'
                  ? t('kernel.acct.api_key')
                  : model.value('acct') === 'product_login'
                    ? t('kernel.acct.product_login')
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
            desc={keyNote(models?.backends[keyProvider]?.has_key === true)}
            control={<ApiKeyControl key={keyProvider} provider={keyProvider} />}
          />
        )}
        {loginShown && <KernelLoginRow backend={dsh ? 'deepseek' : selected} methods={dsh ? [] : savedMethods} />}
        {!ownLogin && <ProviderRow />}
        {!acctShown && !loginShown && <p className={styles.note}>{t('kernel.acpOwnLogin')}</p>}
      </SetSection>
      <SetSection title={t('shared.model')}>
        <SetRow
          id="mainModel"
          title={labelOf('mainModel')}
          desc={list ? i18next.t('settings:rowDesc.mainModel') : kernelModels.failed[mainKey] ? t('shared.modelsFetchFailed', { error: kernelModels.failed[mainKey] }) : t('kernel.mainModelDesc')}
          control={
            <>
              {list ? c.select('mainModel', modelOptions(list, mainModel)) : c.text('mainModel', labelOf('mainModel'), t('shared.modelId'))}
              <Btn disabled={ro || agentdOff || mainKey === 'acp:'} disabledReason={mainKey === 'acp:' ? t('kernel.pickAcpFirst') : undefined} onClick={() => kernelModels.refresh(mainKey)}>
                {t('shared.refreshList')}
              </Btn>
            </>
          }
        />
        <SetRow id="mainEffort" title={labelOf('mainEffort')} desc={i18next.t('settings:rowDesc.mainEffort')} info={t('model.thinkInfo')} control={c.select('mainEffort', effortOptions(list, mainModel, String(model.value('mainEffort') ?? '')))} />
        {routes}
      </SetSection>
    </>
  );
}

/** 服务提供方 of the picked kernel's runtime settings; a catalog profile names the account source it runs with. */
function ProviderRow() {
  const { model, ro, agentdOff, runtime } = useSettings();
  const profiles = (runtime!.wire as { provider_profiles?: ProviderProfile[] }).provider_profiles ?? [];
  const pick = (x: string) => {
    model.set('provider', x);
    const need = profiles.find((p) => p.id === x)?.auth_source;
    if (need && model.value('acct') !== need) model.set('acct', need);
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

/** 「用量上限」: agentd's daily caps over every kernel's calls (models/usage.py), saved at once; the unpriced rate folded, in 开发者模式. */
function CapsSection() {
  const { t } = useTranslation('settingsGroups');
  const c = useControls();
  const shown = useRowShown();
  const { model, diag } = useSettings();
  const rate = t('kernel.perMillion');
  const used = diag.usage;
  const cap = (id: string) => (typeof model.vals[id] === 'number' ? (model.vals[id] as number) : null);
  return (
    <SetSection title={t('kernel.capsSection')}>
      <SetRow
        id="capUsd"
        title={labelOf('capUsd')}
        desc={i18next.t('settings:rowDesc.capUsd')}
        control={
          <>
            {used && <Used label={t('kernel.usedUsd')} used={used.usd} cap={cap('capUsd')} text={`$${used.usd.toFixed(2)}`} />}
            {c.num('capUsd', { min: 0.01, max: 10000, nullable: true, prefix: '$' })}
          </>
        }
      />
      <SetRow
        id="capTokens"
        title={labelOf('capTokens')}
        desc={i18next.t('settings:rowDesc.capTokens')}
        control={
          <>
            {used && <Used label={t('kernel.usedTokens')} used={used.tokens} cap={cap('capTokens')} text={formatTokens(used.tokens)} />}
            {c.num('capTokens', { min: 1, max: 1e12, step: 100000, nullable: true, int: true })}
          </>
        }
      />
      {shown('unpricedIn') && (
        <Fold label={t('kernel.unpriced')}>
          <SetRow id="unpricedIn" title={labelOf('unpricedIn')} desc={i18next.t('settings:rowDesc.unpricedIn')} control={c.num('unpricedIn', { min: 0, max: 1000, prefix: '$', unit: rate })} />
          <SetRow id="unpricedOut" title={labelOf('unpricedOut')} desc={i18next.t('settings:rowDesc.unpricedOut')} control={c.num('unpricedOut', { min: 0, max: 1000, prefix: '$', unit: rate })} />
        </Fold>
      )}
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

/** 「Pi 运行」 for Pi; for another kernel its executable and workspace. */
function RunSection() {
  const { t } = useTranslation('settingsGroups');
  const { model, caps, ro } = useSettings();
  const bridge = getBridge();
  const selected = String(model.value('kernel'));
  // Codex and Claude Code run only the installed CLI; the source choice is Pi's.
  const local = selected === 'codex' || selected === 'claude' || (selected === 'pi' && model.value('runsrc') === 'local');
  const exe = 'exe' in model.draft || selected === model.vals.kernel ? model.value('exe') : null;
  const pickExe = async () => {
    let h;
    try {
      h = await bridge.files.pickFile({ purpose: 'runtime_executable' });
    } catch (e) {
      return model.notify({ message: failure(e).text, severity: 'warning' });
    }
    if (h) model.setHandle('exe', h);
    else model.notify({ message: t('kernel.exe.noFile') });
  };
  const exeRow = local && (
    <SetRow
      id="exe"
      title={labelOf('exe')}
      desc={caps.nativeFilePicker ? t('kernel.exe.descAuto') : t('kernel.exe.descNoPicker')}
      control={
        <>
          <code className={styles.path}>{exe ? String(exe) : t('kernel.exe.auto')}</code>
          <Btn disabled={ro || !caps.nativeFilePicker} disabledReason={t('shared.noFilePicker')} onClick={() => void pickExe()}>
            {t('shared.choose')}
          </Btn>
        </>
      }
    />
  );
  if (selected === 'pi') return <KernelPi>{exeRow}</KernelPi>;
  return (
    <SetSection title={t('kernel.runTitle', { kernel: KERNEL_LABEL[selected] ?? selected })} info={t('kernel.runInfo')}>
      {exeRow}
      <WorkspaceRow />
    </SetSection>
  );
}
