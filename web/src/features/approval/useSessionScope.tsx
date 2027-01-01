import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Approval } from '../../domain';
import i18next from '../../i18n';
import { unmasked } from '../../i18n/unmask';
import styles from './ApprovalCard.module.css';

/** What 本会话都允许 lets through without asking again (api/hooks.py session_grant, sessions/own.py, services/approvals.py). */
function scopeLine(scope: NonNullable<Approval['session_scope']>): string | null {
  const { kind, detail } = scope;
  if (kind === 'all_edits') return i18next.t('features:approval.scope.allEdits');
  if (!detail) return null;
  if (kind === 'pilot') return i18next.t('features:approval.scope.pilot', { name: unmasked(detail) });
  if (kind === 'same_files') return i18next.t('features:approval.scope.sameFiles', { files: detail.replaceAll('\n', i18next.t('features:shared.listSep')) });
  return i18next.t('features:approval.scope.other', { detail: unmasked(detail) });
}

/** 本会话都允许同类操作 on an approval that offers it, with what it lets through. `allow`: what 批准 decides. */
export function useSessionScope(approval: Approval | null) {
  const { t } = useTranslation('features');
  const [on, setOn] = useState(false);
  const offered = approval != null && !approval.dangerous && approval.scope_ok;
  const pilot = approval?.session_scope?.kind === 'pilot';
  const line = offered && approval.session_scope ? scopeLine(approval.session_scope) : null;
  return {
    allow: offered && on ? ('allow_session' as const) : ('allow' as const),
    scope: offered && (
      <>
        <label className={styles.chk}>
          <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} />
          {t(pilot ? 'approval.scopeCheckPilot' : 'approval.scopeCheck')}
        </label>
        {line && <p className={styles.meta}>{line}</p>}
      </>
    ),
  };
}
