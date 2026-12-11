import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import i18next from '../../../i18n';
import { Btn, Missing, Table, TableCell, TableHead, TableRow } from '../../../ui';
import { StatusLamp } from '../../../ui/game';
import { failure } from '../api';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { RUNSRC } from '../fields';
import { labelOf, useRowShown } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { Slab } from '../Slab';
import styles from '../groups.module.css';

/** pi_runner.mjs APPROVED: Pi's own tools that wait for an approval card while 工具审批 is on. */
const PI_APPROVED: ReadonlySet<string> = new Set(['bash', 'powershell', 'write', 'edit']);
/** pi_runner.mjs builtinTools: why Pi leaves one of its tools out on this machine. */
const PI_TOOL_MISSING = ['bash_not_found', 'powershell_not_found', 'rg_not_found', 'fd_not_found'] as const;
const toolMissing = (why: string): why is (typeof PI_TOOL_MISSING)[number] => (PI_TOOL_MISSING as readonly string[]).includes(why);

/** 工作区: where her files go; a picked folder is a draft. */
export function WorkspaceRow({ indent }: { indent?: boolean }) {
  const { t } = useTranslation('settingsGroups');
  const { model, ro, caps } = useSettings();
  const bridge = getBridge();
  const workspace = model.value('workspace');
  const pick = async () => {
    let h;
    try {
      h = await bridge.files.pickFolder({ purpose: 'session_cwd' });
    } catch (e) {
      return model.notify({ message: failure(e).text, severity: 'warning' });
    }
    if (h) model.setHandle('workspace', h);
    else model.notify({ message: t('kernelPi.noFolder') });
  };
  return (
    <SetRow
      id="workspace"
      title={labelOf('workspace')}
      desc={t('kernelPi.workspaceDesc')}
      indent={indent}
      control={
        <>
          <code className={styles.path}>{workspace ? String(workspace) : bridge.platform === 'windows' ? '%USERPROFILE%\\AgenticComplex' : '~/AgenticComplex'}</code>
          <Btn disabled={ro || !caps.nativeFilePicker} disabledReason={t('shared.noFilePicker')} onClick={() => void pick()}>
            {t('shared.choose')}
          </Btn>
        </>
      }
    />
  );
}

/** 「Pi 运行」: tool approval, the cost cap, the workspace; for a developer the run source, `children` (its executable) and the tools its last session found. */
export function KernelPi({ children }: { children?: ReactNode }) {
  const { t } = useTranslation('settingsGroups');
  const { model, runtime } = useSettings();
  const c = useControls();
  const shown = useRowShown();
  const piSession = runtime!.wire.pi_session;
  const piTools: Array<[string, string | null]> = piSession
    ? [...piSession.builtin_tools.map((t): [string, null] => [t, null]), ...Object.entries(piSession.builtin_tools_unavailable)]
    : [];
  const piApproval = model.value('piApproval') === true;
  // Only a saved, ready Pi knows its model has no catalog price; the cap then never stops a run.
  const unpriced = runtime!.selected === 'pi' && runtime!.ready && runtime!.wire.capability_flags?.catalog_priced === false;
  return (
    <SetSection title={t('kernelPi.section')} info={t('kernelPi.info')}>
      <SetRow
        id="piApproval"
        title={labelOf('piApproval')}
        desc={piApproval ? t('kernelPi.approval.descOn') : t('kernelPi.approval.descOff')}
        descTone={piApproval ? undefined : 'attention'}
        info={t('kernelPi.approval.info')}
        control={c.toggle('piApproval', labelOf('piApproval'))}
      />
      <SetRow
        id="maxCost"
        title={labelOf('maxCost')}
        desc={unpriced ? t('kernelPi.maxCost.unpriced') : t('kernelPi.maxCost.desc')}
        control={c.stepper('maxCost', 0.5, 20, 0.5, 2, (n) => `$${n.toFixed(2)}`, unpriced, t('kernelPi.maxCost.unpricedShort'))}
      />
      <WorkspaceRow />
      <SetRow id="runsrc" title={labelOf('runsrc')} desc={i18next.t('settings:rowDesc.runsrc')} control={c.seg('runsrc', RUNSRC)} />
      {children}
      {shown('piTools') &&
        (piSession ? (
          <Slab id="piTools" title={labelOf('piTools')}>
            <Table
              label={t('kernelPi.toolsLabel')}
              head={
                <TableHead>
                  <TableCell head>{t('kernelPi.tool')}</TableCell>
                  <TableCell head>{t('shared.table.status')}</TableCell>
                  <TableCell head>{t('kernelPi.path')}</TableCell>
                  <TableCell head>{t('kernelPi.approvalHead')}</TableCell>
                </TableHead>
              }
            >
              {piTools.map(([name, why]) => {
                const shell = name === 'bash' ? piSession.shell.bash : name === 'powershell' ? piSession.shell.powershell : null;
                return (
                  <TableRow key={name} id={name}>
                    <TableCell mono>{name}</TableCell>
                    <TableCell>{why ? <StatusLamp size="sm" state="broken" label={toolMissing(why) ? t(`kernelPi.toolMissing.${why}`) : why} /> : <StatusLamp size="sm" state="ok" label={t('shared.available')} />}</TableCell>
                    <TableCell mono>{shell ?? <Missing why="na" />}</TableCell>
                    <TableCell>{!why && piApproval && PI_APPROVED.has(name) ? t('kernelPi.needsApproval') : <Missing why="na" />}</TableCell>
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
