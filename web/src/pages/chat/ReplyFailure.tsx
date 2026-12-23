import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { modelTrouble, nextOf } from '../../domain/replyFailure';
import { TroubleLink } from '../../features/help';
import { navigate } from '../../shell/nav';
import { Btn } from '../../ui';
import styles from './Messages.module.css';

export interface ReplyFailureProps {
  reason: string;
  code: string | null;
  /** The model service's own text, its keys masked by agentd. */
  detail: string | null;
  /** Sending the line again can help (canRetry); without it the row offers only the step that fixes the cause. */
  helps: boolean;
  /** Absent for a line that cannot be sent again, or already was. */
  retry?: (() => void) | undefined;
  busy?: boolean;
}

/** Why a reply failed, and 重试 or the one step to take first. */
export function ReplyFailure({ reason, code, detail, helps, retry, busy }: ReplyFailureProps) {
  const { t } = useTranslation('common');
  const [raw, setRaw] = useState(false);
  const next = helps ? undefined : nextOf(code);
  return (
    <>
      ■ {reason}
      {next && (
        <Btn size="sm" variant="text" onClick={() => navigate(next.to)}>
          {next.label}
        </Btn>
      )}
      {helps && retry && (
        <Btn size="sm" variant="text" loading={busy} onClick={retry}>
          {t('actions.retry')}
        </Btn>
      )}
      {helps && modelTrouble(code) && <TroubleLink entry="model-offline" />}
      {detail && (
        <Btn size="sm" variant="text" aria-expanded={raw} onClick={() => setRaw(!raw)}>
          {t('actions.details')}
        </Btn>
      )}
      {detail && raw && <span className={styles.cause}>{detail}</span>}
    </>
  );
}
