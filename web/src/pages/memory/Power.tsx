import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import { shellFailure } from '../character/labels';
import { navigate } from '../../shell/nav';
import { switchRoute } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { PowerState } from '../../ui/game';

export function Off({ plugin, title, reason, children }: { plugin: PluginId; title: string; reason: string; children: ReactNode }) {
  const { t } = useTranslation('common');
  return (
    <PowerState state="off" mode="page" title={title} reason={reason} action={{ label: t('actions.turnOnInSettings'), onClick: () => navigate(switchRoute(plugin)) }}>
      {children}
    </PowerState>
  );
}

export function Unlinked({ title, reason, children }: { title: string; reason: string; children: ReactNode }) {
  const { t } = useTranslation(['memory', 'common']);
  const [busy, setBusy] = useState(false);
  const restart = () => {
    if (busy) return;
    setBusy(true);
    void getBridge()
      .supervisor.restart('agentd')
      .then(
        () => toast(t('power.restartRequested')),
        (e: unknown) =>
          toast(t('power.restartFailed', { reason: shellFailure(e) }), {
            severity: 'danger',
            action: { label: t('power.openDiag'), onClick: () => navigate({ page: 'diag', item: 'agentd' }) },
          }),
      )
      .finally(() => setBusy(false));
  };
  return (
    <PowerState state="unlinked" mode="page" title={title} reason={reason} action={{ label: busy ? t('power.restarting') : t('common:actions.restartBackgroundService'), onClick: restart }}>
      {children}
    </PowerState>
  );
}
