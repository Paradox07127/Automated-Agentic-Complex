import { createContext, useContext, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useBackendRecovering, useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { codeText } from '../../domain/errorText';
import i18next from '../../i18n';
import { ConfigErrorBar } from '../../pages/settings/ConfigErrorBar';
import { Slot } from '../../shell/headerSlot';
import { navigate } from '../../shell/nav';
import { PageIssues, staleTime } from '../../ui';
import { PowerState } from '../../ui/game';

const KeysCtx = createContext<HTMLElement | null>(null);

/** A page's own keys in the bar that says agentd is away. */
export function AwayKeys({ children }: { children: ReactNode }) {
  const at = useContext(KeysCtx);
  return at && createPortal(children, at);
}

/** The page the shell shows and the one place it speaks of its reads: above it, that agentd is away, else what could not be read and why. */
export function PageReads({ page, children }: { page?: string | undefined; children: ReactNode }) {
  const { t } = useTranslation(['features', 'ui', 'common']);
  const rt = useRuntimeSnapshot();
  const [keys, setKeys] = useState<HTMLElement | null>(null);
  const refused = rt?.agentd_connection === 'unauthorized';
  const down = refused || rt?.agentd_connection === 'offline';
  const recovering = useBackendRecovering(down) && !refused;
  const why = refused ? i18next.t('overview:page.lostUnauthorized') : recovering ? t('fix.readsWhenBack') : (codeText(rt?.processes.agentd.code) ?? i18next.t('domain:errorText.code.offline'));
  return (
    <PageIssues
      offline={down}
      into={(bars, away) => (
        <Slot name="bars">
          {/* 主页 has its own place for it. */}
          {(rt?.config_error ?? rt?.config_broke) != null && page !== 'home' && <ConfigErrorBar />}
          {/* A config.json that did not load at the start keeps all else from running. */}
          {rt?.config_error == null && (away ?? (down && page === 'diag')) && (
            <PowerState
              state="unlinked"
              mode="block"
              title={t(recovering ? 'common:status.backendRecovering' : 'common:status.backendDown')}
              reason={[why, away?.at && t('ui:errBar.staleData', { time: staleTime(away.at) })].filter(Boolean).join(' │ ')}
              // 诊断 is where the key leads.
              action={recovering || page === 'diag' ? undefined : { label: t('fix.actions.open_diag'), onClick: () => navigate({ page: 'diag', item: 'agentd' }) }}
              more={<span ref={setKeys} style={{ display: 'contents' }} />}
            >
              {null}
            </PowerState>
          )}
          {rt?.config_error == null && bars}
        </Slot>
      )}
    >
      <KeysCtx value={keys}>{children}</KeysCtx>
    </PageIssues>
  );
}
