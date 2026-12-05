import type { ReactNode } from 'react';
import { getBridge } from '../../bridge';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import { navigate } from '../../shell/nav';
import { toast } from '../../shell/toast';
import { PowerState } from '../../ui/game';

/** A tab whose plug-in is off: the tab's content stays, greyed and inert, under a board that leads to its switch. */
export function Off({ plugin, group = 'privacy', title, reason, children }: { plugin: PluginId; group?: 'privacy' | 'kernel' | 'perm'; title: string; reason: string; children: ReactNode }) {
  return (
    <PowerState state="off" mode="page" title={title} reason={reason} action={{ label: '前往开启', onClick: () => navigate({ page: 'settings', group, item: `plugins.${plugin}` }) }}>
      {children}
    </PowerState>
  );
}

const restart = () =>
  void getBridge().supervisor.restart('agentd').then(
    () => toast('已请求重启后台服务'),
    () => toast('未能重启后台服务：请在诊断页查看详情'),
  );

/** agentd gone, or without the route a tab reads: no settings row fixes it, so the button restarts the backend. */
export function Unlinked({ title, reason, children }: { title: string; reason: string; children: ReactNode }) {
  return (
    <PowerState state="unlinked" mode="page" title={title} reason={reason} action={{ label: '重启后台服务', onClick: restart }}>
      {children}
    </PowerState>
  );
}
