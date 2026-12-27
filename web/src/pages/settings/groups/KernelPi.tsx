import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type AgenticComplexBridge, type PickedHandle } from '../../../bridge';
import { defaultWorkspaceText } from '../../../bridge/platformText';
import i18next from '../../../i18n';
import { usePlugins } from '../../../shell/plugins';
import { Btn, Missing, StatusTag, Table, TableCell, TableHead, TableRow } from '../../../ui';
import { failure } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { RUNSRC } from '../fields';
import { labelOf, useRowShown } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { Slab } from '../Slab';
import styles from '../groups.module.css';

/** pi_runner.mjs builtinTools: why Pi leaves one of its tools out on this machine. */
const PI_TOOL_MISSING = ['bash_not_found', 'powershell_not_found', 'rg_not_found', 'fd_not_found'] as const;
const toolMissing = (why: string): why is (typeof PI_TOOL_MISSING)[number] => (PI_TOOL_MISSING as readonly string[]).includes(why);

/** A path picked with the system's picker, saved at once; `none`: what is said when nothing was picked. */
export function PathRow({ id, desc, off, value, pick, none }: { id: 'workspace' | 'exe'; desc: string; off?: string; value: string; pick: (files: AgenticComplexBridge['files']) => Promise<PickedHandle | null>; none: string }) {
  const { t } = useTranslation('settingsGroups');
  const { model, ro } = useSettings();
  const choose = () =>
    pick(getBridge().files).then(
      (h) => (h ? void model.setHandle(id, h) : model.notify({ message: none })),
      (e: unknown) => model.notify({ message: failure(e).text, severity: 'danger' }),
    );
  return (
    <SetRow
      id={id}
      title={labelOf(id)}
      desc={desc}
      disabled={off != null}
      disabledReason={off}
      control={
        <>
          <code className={styles.path}>{value}</code>
          <Btn size="sm" disabled={ro} disabledReason={t('shared.cantOperate')} onClick={() => void choose()}>
            {t('shared.choose')}
          </Btn>
        </>
      }
    />
  );
}

/** `off`: why the row is unavailable. */
export function WorkspaceRow({ off }: { off?: string }) {
  const { t } = useTranslation('settingsGroups');
  const { model } = useSettings();
  return <PathRow id="workspace" desc={off ?? t('kernelPi.workspaceDesc')} off={off} value={String(model.value('workspace') || defaultWorkspaceText())} pick={(files) => files.pickFolder({ purpose: 'session_cwd' })} none={t('kernelPi.noFolder')} />;
}

export function KernelPi({ children }: { children?: ReactNode }) {
  const { t } = useTranslation('settingsGroups');
  const { runtime } = useSettings();
  const c = useControls();
  const shown = useRowShown();
  const piSession = runtime!.wire.pi_session;
  const piTools: Array<[string, string | null]> = piSession
    ? [...piSession.builtin_tools.map((t): [string, null] => [t, null]), ...Object.entries(piSession.builtin_tools_unavailable)]
    : [];
  // Pi's own tools join the chat only while 派发任务与定时任务 runs.
  const toolsOff = usePlugins().personal_agent ? undefined : t('kernelPi.tasksOff');
  return (
    <SetSection title={t('engine.run')}>
      <SetRow
        id="maxCost"
        title={labelOf('maxCost')}
        desc={t('kernelPi.maxCost.desc')}
        control={c.num('maxCost', { min: 0.01, max: 100, step: 0.5, format: (n) => `$${n.toFixed(2)}`, snap: true, freeInput: true, unread: true })}
      />
      <WorkspaceRow off={toolsOff} />
      <SetRow id="runsrc" title={labelOf('runsrc')} desc={i18next.t('settings:rowDesc.runsrc')} control={c.choice('runsrc', RUNSRC)} />
      {children}
      {shown('piTools') &&
        (piSession ? (
          <Slab
            id="piTools"
            title={labelOf('piTools')}
            desc={piSession.mcp_unavailable?.length ? t('kernelPi.mcpUnavailable', { names: piSession.mcp_unavailable.join(i18next.t('settings:listSep')) }) : undefined}
          >
            <Table
              label={t('kernelPi.toolsLabel')}
              head={
                <TableHead>
                  <TableCell head>{t('kernelPi.tool')}</TableCell>
                  <TableCell head>{t('shared.table.status')}</TableCell>
                  <TableCell head>{t('kernelPi.path')}</TableCell>
                </TableHead>
              }
            >
              {piTools.map(([name, why]) => {
                const shell = name === 'bash' ? piSession.shell.bash : name === 'powershell' ? piSession.shell.powershell : null;
                return (
                  <TableRow key={name} id={name}>
                    <TableCell mono>{name}</TableCell>
                    <TableCell>{why ? <StatusTag state="broken" label={toolMissing(why) ? t(`kernelPi.toolMissing.${why}`) : why} /> : <StatusTag state="ok" label={t('shared.available')} />}</TableCell>
                    <TableCell mono>{shell ?? <Missing why="na" />}</TableCell>
                  </TableRow>
                );
              })}
            </Table>
          </Slab>
        ) : (
          <SetRow id="piTools" title={labelOf('piTools')} control={<Missing why="na" reason={t('kernelPi.notStarted')} />} />
        ))}
    </SetSection>
  );
}
