import type { ComponentProps, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useBackendRecovering, useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { codeText } from '../../domain/errorText';
import i18next from '../../i18n';
import { ConfigErrorBar } from '../../pages/settings/ConfigErrorBar';
import { Slot } from '../../shell/headerSlot';
import { PageIssues, staleTime } from '../../ui';
import { BackendDown } from './BackendDown';

export interface PageReadsProps extends Pick<ComponentProps<typeof BackendDown>, 'onDiag' | 'more'> {
  /** Default: the shell has no connection to agentd. */
  away?: boolean;
  children: ReactNode;
}

/** A page and the one place it speaks of its reads: above it, that agentd is away, else what could not be read and why. */
export function PageReads({ away, onDiag, more, children }: PageReadsProps) {
  const { t } = useTranslation(['features', 'ui']);
  const rt = useRuntimeSnapshot();
  const refused = rt?.agentd_connection === 'unauthorized';
  const down = away ?? (refused || rt?.agentd_connection === 'offline');
  const recovering = useBackendRecovering(down) && !refused;
  const why = refused ? i18next.t('overview:page.lostUnauthorized') : recovering ? t('fix.readsWhenBack') : (codeText(rt?.processes.agentd.code) ?? i18next.t('domain:errorText.code.offline'));
  return (
    <PageIssues
      offline={down}
      into={(bars, at) => (
        <Slot name="bars">
          {rt?.config_broke != null && <ConfigErrorBar />}
          {!down ? bars : rt?.config_error != null ? <ConfigErrorBar /> : (
            <BackendDown mode="block" refused={refused} onDiag={onDiag} more={more} reason={[why, at ? t('ui:errBar.staleData', { time: staleTime(at) }) : null].filter(Boolean).join(' │ ')}>
              {null}
            </BackendDown>
          )}
        </Slot>
      )}
    >
      {children}
    </PageIssues>
  );
}
