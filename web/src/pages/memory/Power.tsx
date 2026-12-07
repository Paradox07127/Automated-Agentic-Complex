import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import i18next from '../../i18n';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import { navigate } from '../../shell/nav';
import { toast } from '../../shell/toast';
import { PowerState } from '../../ui/game';

/** A tab whose plug-in is off: the tab's content stays, greyed and inert, under a board that leads to its switch. */
export function Off({ plugin, group = 'privacy', title, reason, children }: { plugin: PluginId; group?: 'privacy' | 'kernel' | 'perm'; title: string; reason: string; children: ReactNode }) {
  const { t } = useTranslation('common');
  return (
    <PowerState state="off" mode="page" title={title} reason={reason} action={{ label: t('actions.turnOnInSettings'), onClick: () => navigate({ page: 'settings', group, item: `plugins.${plugin}` }) }}>
      {children}
    </PowerState>
  );
}

const restart = () =>
  void getBridge().supervisor.restart('agentd').then(
    () => toast(i18next.t('memory:power.restartRequested')),
    () => toast(i18next.t('memory:power.restartFailed')),
  );

/** agentd gone, or without the route a tab reads: no settings row fixes it, so the button restarts the backend. */
export function Unlinked({ title, reason, children }: { title: string; reason: string; children: ReactNode }) {
  const { t } = useTranslation('common');
  return (
    <PowerState state="unlinked" mode="page" title={title} reason={reason} action={{ label: t('actions.restartBackgroundService'), onClick: restart }}>
      {children}
    </PowerState>
  );
}
