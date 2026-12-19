import { Trans, useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { fromTurnNow, fromWaiting } from '../../domain/adapt';
import { RawFold } from '../../features/trace';
import { useToast } from '../../shell/toast';
import { SecHead } from '../../ui';
import { GameFrame, MicroLabel, StatusLamp } from '../../ui/game';
import { GatePanel, gateHolds } from './GatePanel';
import { sourceLabel } from './model';
import { NowPanel } from './NowPanel';
import { PhaseStack } from './PhaseStack';
import { why } from './useDiagActions';
import type { WireDiagState } from '../../domain/wire';
import styles from './State.module.css';

export interface InternalStateProps {
  d: WireDiagState;
}

/** 状态: the turn in progress, the proactive speech gate and what she is doing now, the raw /diag/state folded last. */
export function InternalState({ d }: InternalStateProps) {
  const { t } = useTranslation(['diag', 'common']);
  const toast = useToast();
  const copyRaw = (text: string) => {
    getBridge()
      .clipboard.writeText(text)
      .then(() => toast(t('actions.copiedRaw')))
      .catch((e: unknown) => toast(t('actions.copyFailed', { why: why(e) }), { severity: 'danger' }));
  };
  const turn = fromTurnNow(d.turn);
  const live = turn != null && turn.phase != null && turn.phase !== 'ended';
  const holds = gateHolds(d.gate);
  const raw = JSON.stringify(d, null, 2);
  return (
    <section className={styles.sec} aria-label={t('state.section')} data-nav-target="diag-state">
      <SecHead
        title={t('state.turn')}
        right={
          <span className={styles.dim}>
            <Trans
              t={t}
              i18nKey="state.mismatch"
              values={{ mismatched: d.turn.language.mismatched, lines: d.turn.language.lines }}
              components={{ num: <b className="num" /> }}
            />
          </span>
        }
      />
      <div className={styles.phase}>
        <StatusLamp state={live ? 'running' : 'idle'} label={live ? sourceLabel(d.turn.source ?? '') : t('common:status.idle')} />
        {live && turn ? <PhaseStack turn={turn} /> : <span className={styles.dim}>{turn ? t('state.ended') : t('state.noTurn')}</span>}
        <MicroLabel>TURN LIVE</MicroLabel>
      </div>
      <div className={styles.two}>
        <GameFrame title={t('state.gate')} micro="GATE" label={t('state.gate')}>
          <div className={styles.panel}>
            <div className={styles.lampHead}>
              <StatusLamp state={holds.length ? 'warning' : 'ok'} label={holds.length ? t('state.held') : t('state.clear')} />
            </div>
            <GatePanel waiting={fromWaiting(d.gate)} gate={d.gate} />
          </div>
        </GameFrame>
        <GameFrame title={t('state.now')} micro="CURRENT" label={t('state.now')}>
          <div className={styles.panel}>
            <NowPanel d={d} />
          </div>
        </GameFrame>
      </div>
      <RawFold
        raw={raw}
        rawLabel={t('state.raw')}
        onCopy={copyRaw}
      />
    </section>
  );
}
