import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import { navigate } from '../../shell/nav';
import { switchRoute } from '../../shell/switches';
import { PowerState } from '../../ui/game';

export function Off({ plugin, title, reason, children }: { plugin: PluginId; title: string; reason: string; children: ReactNode }) {
  const { t } = useTranslation('common');
  return (
    <PowerState state="off" mode="page" title={title} reason={reason} action={{ label: t('actions.turnOnInSettings'), onClick: () => navigate(switchRoute(plugin)) }}>
      {children}
    </PowerState>
  );
}
