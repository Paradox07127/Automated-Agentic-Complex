import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useBackendRecovering } from '../../data/runtimeSnapshot';
import { navigate } from '../../shell/nav';
import { PowerState } from '../../ui/game';

/** A page's stand-in while agentd does not answer; `refused`: it runs and turned the app away. A block that is not `down` shows only
 *  its content, which stays mounted when the backend goes and comes back. `onDiag`: the page is 诊断 itself, no key leads there. */
export function BackendDown({ mode, down = true, reason, refused = false, onDiag = false, more, children }: { mode: 'page' | 'block'; down?: boolean; reason: string; refused?: boolean; onDiag?: boolean; more?: ReactNode; children: ReactNode }) {
  const { t } = useTranslation(['common', 'features']);
  const recovering = useBackendRecovering(true) && !refused;
  return (
    <PowerState
      state={down ? 'unlinked' : null}
      mode={mode}
      title={t(recovering ? 'status.backendRecovering' : 'status.backendDown')}
      reason={reason}
      action={recovering || onDiag ? undefined : { label: t('features:fix.actions.open_diag'), onClick: () => navigate({ page: 'diag', item: 'agentd' }) }}
      more={more}
    >
      {children}
    </PowerState>
  );
}
