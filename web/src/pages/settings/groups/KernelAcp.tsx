import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { openHelp } from '../../../features/help/open';
import { Btn, Empty, Missing, RadioDot, Skel, StatusTag, Table, TableCell, TableHead, TableRow } from '../../../ui';
import { useSettings } from '../ctx';
import { failure, readAcpAgents, type AcpAgent } from '../api';
import { labelOf } from '../registry';
import { Slab } from '../Slab';
import styles from '../groups.module.css';

const authNames = (a: AcpAgent) => (a.probe?.auth_methods ?? []).map((m) => m.name ?? m.id ?? '').filter(Boolean).join(i18next.t('settingsGroups:shared.listSep'));

export function useAcpAgents(agentdOff: boolean, enabled: boolean) {
  const [list, setList] = useState<AcpAgent[] | null>(null);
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
  return { list, error, probing, refresh, reload: () => load() };
}

export type AcpState = ReturnType<typeof useAcpAgents>;

/** `busy`: a pick is being saved. */
export function AcpAgentSlab({ acp, busy, onSwitch }: { acp: AcpState; busy: boolean; onSwitch: (id: string, agent: AcpAgent) => void }) {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, agentdOff } = useSettings();
  const picked = String(model.value('acpAgent'));
  const pick = (id: string) => {
    const a = acp.list?.find((x) => x.id === id);
    if (ro || busy || !a?.found || (id === picked && model.value('kernel') === 'acp')) return;
    onSwitch('acp', a);
  };
  const status = (a: AcpAgent) => {
    if (!a.found) return <StatusTag state="broken" label={t('kernelAcp.gone')} />;
    if (!a.probe) return <StatusTag state="idle" label={t('kernelAcp.notProbed')} />;
    if (a.probe.ok) return <StatusTag state="ok" label={t('shared.available')} />;
    const methods = authNames(a);
    return <StatusTag state="broken" label={methods ? t('kernelAcp.needLogin', { methods }) : t('kernelAcp.probeFailed')} />;
  };

  return (
    <Slab
      id="acpAgent"
      indent
      title={labelOf('acpAgent')}
      right={
        <>
          <Btn variant="link" onClick={() => openHelp({ entryId: 'other-kernels' })}>
            {t('kernelAcp.howTo')}
          </Btn>
          <Btn loading={acp.probing} disabled={agentdOff} disabledReason={t('shared.agentdOff')} onClick={() => void acp.refresh()}>
            {t('shared.recheck')}
          </Btn>
        </>
      }
    >
      {acp.error && !acp.list ? (
        <p className={styles.note}>{t('kernelAcp.readFailed', { error: acp.error })}</p>
      ) : !acp.list ? (
        <Skel rows={2} label={t('kernelAcp.reading')} />
      ) : (
        <>
          {acp.error && <p className={styles.note}>{t('kernelAcp.recheckFailed', { error: acp.error })}</p>}
          {acp.list.length === 0 ? (
            <Empty size="compact" title={t('kernelAcp.none')} desc={t('kernelAcp.noneHint')} />
          ) : (
            <Table
              label={t('kernelAcp.tableLabel')}
              selected={picked}
              onSelect={pick}
              head={
                <TableHead>
                  <TableCell head />
                  <TableCell head>{t('kernelAcp.name')}</TableCell>
                  <TableCell head>{t('shared.table.version')}</TableCell>
                  <TableCell head>{t('shared.table.status')}</TableCell>
                </TableHead>
              }
            >
              {acp.list.map((a) => (
                <TableRow key={a.id} id={a.id}>
                  <TableCell>
                    <RadioDot size="sm" checked={a.id === picked} label={a.name} disabled={ro || !a.found} />
                  </TableCell>
                  <TableCell>{a.name}</TableCell>
                  <TableCell mono>{a.version ?? <Missing why="na" />}</TableCell>
                  <TableCell>{status(a)}</TableCell>
                </TableRow>
              ))}
            </Table>
          )}
        </>
      )}
    </Slab>
  );
}
