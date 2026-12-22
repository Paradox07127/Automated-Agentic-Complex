import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import i18next from '../../i18n';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import { shellFailure } from '../character/labels';
import { navigate } from '../../shell/nav';
import { switchRoute } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { PowerState } from '../../ui/game';

/** A tab whose plug-in is off: the tab's content stays, greyed and inert, under a board that leads to its switch. */
export function Off({ plugin, title, reason, children }: { plugin: PluginId; title: string; reason: string; children: ReactNode }) {
  const { t } = useTranslation('common');
  return (
    <PowerState state="off" mode="page" title={title} reason={reason} action={{ label: t('actions.turnOnInSettings'), onClick: () => navigate(switchRoute(plugin)) }}>
      {children}
    </PowerState>
  );
}

/** agentd gone, or without the route a tab reads: no settings row fixes it, so the button restarts the backend. */
export function Unlinked({ title, reason, children }: { title: string; reason: string; children: ReactNode }) {
  const { t } = useTranslation('common');
  // While the restart call runs the button says so and takes no second press; the page leaves this board once agentd answers.
  const [busy, setBusy] = useState(false);
  const restart = () => {
    if (busy) return;
    setBusy(true);
    void getBridge()
      .supervisor.restart('agentd')
      .then(
        () => toast(i18next.t('memory:power.restartRequested')),
        (e: unknown) =>
          toast(i18next.t('memory:power.restartFailed', { reason: shellFailure(e) }), {
            severity: 'danger',
            action: { label: i18next.t('memory:power.openDiag'), onClick: () => navigate({ page: 'diag', item: 'agentd' }) },
          }),
      )
      .finally(() => setBusy(false));
  };
  return (
    <PowerState state="unlinked" mode="page" title={title} reason={reason} action={{ label: busy ? i18next.t('memory:power.restarting') : t('actions.restartBackgroundService'), onClick: restart }}>
      {children}
    </PowerState>
  );
}
