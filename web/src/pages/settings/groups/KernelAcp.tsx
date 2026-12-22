import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { Fold } from '../../../ui/Fold';
import { Btn, Missing, RadioDot, Skel, StatusTag, Table, TableCell, TableHead, TableRow } from '../../../ui';
import { useSettings } from '../ctx';
import { failure, installAcpAgent, readAcpAgents, type AcpAgent, type AcpAgents, type AcpInstall } from '../api';
import { RUNSRC } from '../fields';
import { labelOf } from '../registry';
import { Slab } from '../Slab';
import { usable } from './KernelCard';
import styles from '../groups.module.css';

const acpKey = (a: AcpAgent) => `${a.source}:${a.id}`;
const authNames = (a: AcpAgent | undefined) => (a?.probe?.auth_methods ?? []).map((m) => m.name ?? m.id ?? '').filter(Boolean).join(i18next.t('settingsGroups:shared.listSep'));

/** `/character/acp/agents` for the ACP picker and the route table, read only while `enabled` (harness_bridge); `refresh` re-runs
 *  the local agents' initialize probe. */
export function useAcpAgents(agentdOff: boolean, enabled: boolean) {
  const [list, setList] = useState<AcpAgents | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const load = (probe = false, live = () => true) =>
    readAcpAgents(probe).then(
      (a) => {
        if (!live()) return;
        setList(a);
        setError(null);
      },
      (e) => {
        if (live()) setError(failure(e).text);
      },
    );
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    load(false, () => live);
    return () => {
      live = false;
    };
  }, [agentdOff, enabled]);
  const refresh = () => {
    setProbing(true);
    return load(true).finally(() => setProbing(false));
  };
  const reload = () => load();
  return { list, error, probing, refresh, reload };
}

export type AcpState = ReturnType<typeof useAcpAgents>;

/** ACP 智能体: the installed agents, then those npx or uvx would download in a fold; picking one is a draft. */
export function AcpAgentSlab({ acp, onSwitch }: { acp: AcpState; onSwitch: (id: string) => void }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { model, ro, agentdOff, runtime } = useSettings();
  const [installing, setInstalling] = useState<string | null>(null);
  const list = runtime!.runtimes;
  const agents = acp.list ? [...acp.list.agents.filter((a) => a.source === 'local'), ...acp.list.agents.filter((a) => a.source !== 'local')] : [];
  const runnable = (a: AcpAgent) => a.source === 'local' || (a.source === 'npx' ? acp.list?.npx : acp.list?.uvx) === true;
  const saved = `${String(runtime!.wire.acp_launcher)}:${String(runtime!.wire.acp_agent)}`;
  // A bridge of a harness with its own kernel stays pickable only while it is the saved agent.
  const pickable = (a: AcpAgent) => runnable(a) && (!a.native_backend || acpKey(a) === saved);
  // Agents that only run through npx or uvx wait in a fold; the saved one stays in view.
  const installed = agents.filter((a) => a.source === 'local' || acpKey(a) === saved);
  const more = agents.filter((a) => !installed.includes(a));
  const pickAcp = (key: string) => {
    const a = agents.find((x) => acpKey(x) === key);
    if (ro || !a || !pickable(a)) return;
    model.set('acpAgent', a.id);
    model.set('acpLauncher', a.source);
  };
  const acpSel = `${String(model.value('acpLauncher'))}:${String(model.value('acpAgent'))}`;
  const installAcp = (a: AcpAgent) => {
    setInstalling(a.id);
    model.notify({ message: t('kernelAcp.installStarted', { name: a.name }), persistent: true });
    const fail = (why: string) => model.notify({ message: t('kernelAcp.installFailed', { name: a.name, error: why }), severity: 'danger', persistent: true });
    const exitWhy = (r: AcpInstall) => [r.exit == null ? t('common:status.timedOut') : t('kernelAcp.exitCode', { code: r.exit }), r.output_tail.trim().split('\n').pop()].filter(Boolean).join(' │ ');
    return installAcpAgent(a.id)
      .then((r) => (r.ok ? model.notify({ message: t('kernelAcp.installed', { name: a.name }), severity: 'success' }) : fail(exitWhy(r))), (e) => fail(failure(e).text))
      .finally(() => (setInstalling(null), void acp.reload()));
  };
  const acpTable = (label: string, rows: AcpAgent[]) => (
    <Table
      label={label}
      selected={acpSel}
      onSelect={pickAcp}
      head={
        <TableHead>
          <TableCell head />
          <TableCell head>{t('kernelAcp.name')}</TableCell>
          <TableCell head>{t('shared.table.version')}</TableCell>
          <TableCell head>{t('shared.table.source')}</TableCell>
          <TableCell head>{t('shared.table.status')}</TableCell>
        </TableHead>
      }
    >
      {rows.map((a) => {
        const key = acpKey(a);
        const on = acpSel === key;
        const off = ro || !pickable(a);
        const names = authNames(a);
        const native = a.native_backend ? list.find((x) => x.id === a.native_backend) : undefined;
        const nativeName = native?.name ?? a.native_backend;
        return (
          <TableRow key={key} id={key}>
            <TableCell>
              <RadioDot size="sm" checked={on} label={a.name} disabled={off} />
            </TableCell>
            <TableCell>{a.name}</TableCell>
            <TableCell mono>{a.version ?? <Missing why="na" />}</TableCell>
            <TableCell>{a.source === 'local' ? RUNSRC.find((o) => o.value === 'local')?.label : a.source}</TableCell>
            <TableCell>
              {a.native_backend ? (
                <span className={styles.cellActs} onClick={(e) => e.stopPropagation()}>
                  <StatusTag state="idle" label={t('kernelAcp.direct')} />
                  <Btn disabled={ro || !native || !usable(native)} disabledReason={!native || !usable(native) ? t('kernelAcp.nativeMissing', { name: String(nativeName) }) : t('shared.cantOperate')} onClick={() => onSwitch(a.native_backend!)}>{t('kernelAcp.switchTo', { name: String(nativeName) })}</Btn>
                </span>
              ) : a.source !== 'local' ? (
                <span className={styles.cellActs} onClick={(e) => e.stopPropagation()}>
                  <Btn disabled={off} disabledReason={runnable(a) ? undefined : t('kernelAcp.launcherMissing', { launcher: a.source })} onClick={() => pickAcp(key)}>
                    {t('kernelAcp.downloadRun')}
                  </Btn>
                  <Btn loading={installing === a.id} disabled={ro || agentdOff || installing != null} disabledReason={agentdOff ? t('shared.agentdOff') : installing != null ? t('kernelAcp.installing') : t('shared.cantOperate')} onClick={() => void installAcp(a)}>
                    {t('kernelAcp.install')}
                  </Btn>
                </span>
              ) : !a.probe ? (
                <StatusTag state="idle" label={t('kernelAcp.notProbed')} />
              ) : a.probe.ok ? (
                <StatusTag state="ok" label={t('shared.available')} />
              ) : (
                <StatusTag state="broken" label={names ? t('kernelAcp.needLogin', { methods: names }) : t('kernelAcp.probeFailed')} />
              )}
              {on && ('acpAgent' in model.draft || 'acpLauncher' in model.draft) && <span className={styles.att}> {t('shared.notApplied')}</span>}
            </TableCell>
          </TableRow>
        );
      })}
    </Table>
  );

  return (
    <Slab
      id="acpAgent"
      indent
      title={labelOf('acpAgent')}
      right={
        <Btn loading={acp.probing} disabled={agentdOff} disabledReason={t('shared.agentdOff')} onClick={() => void acp.refresh()}>
          {t('shared.recheck')}
        </Btn>
      }
    >
      {acp.error && !acp.list ? (
        <p className={styles.note}>{t('kernelAcp.readFailed', { error: acp.error })}</p>
      ) : !acp.list ? (
        <Skel rows={2} label={t('kernelAcp.reading')} />
      ) : agents.length === 0 ? (
        <p className={styles.note}>{t('kernelAcp.none')}</p>
      ) : (
        <>
          {acp.error && <p className={styles.note}>{t('kernelAcp.recheckFailed', { error: acp.error })}</p>}
          {installed.length > 0 && acpTable(t('kernelAcp.tableLabel'), installed)}
          {more.length > 0 && <Fold label={t('kernelAcp.more')}>{acpTable(t('kernelAcp.more'), more)}</Fold>}
        </>
      )}
    </Slab>
  );
}
