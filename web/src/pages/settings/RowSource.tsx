import type { ReactNode } from 'react';
import i18next from '../../i18n';
import { SettingsCtx, useSettings } from './ctx';

/** Rows of the other source than their group's: read-only only while their own source is out, config.json unreadable or agentd down. */
export function RowSource({ of, children }: { of: 'native' | 'agentd'; children: ReactNode }) {
  const ctx = useSettings();
  const ro = of === 'native' ? ctx.nativeErr === true : ctx.agentdOff;
  const roReason = i18next.t(of === 'native' ? 'settings:page.nativeRo' : 'settings:page.agentdRo');
  return <SettingsCtx.Provider value={{ ...ctx, ro, roReason }}>{children}</SettingsCtx.Provider>;
}
