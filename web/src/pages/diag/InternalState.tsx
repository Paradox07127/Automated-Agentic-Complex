import { useMemo } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { fromTurnNow, fromWaiting } from '../../domain/adapt';
import { RawFold } from '../../features/trace';
import { SecHead } from '../../ui';
import { GameFrame, MicroLabel, StatusLamp } from '../../ui/game';
import { GatePanel, gateHolds } from './GatePanel';
import { sourceLabel } from './model';
import { NowPanel } from './NowPanel';
import { PhaseStack } from './PhaseStack';
import { useCopyRaw } from './useDiagActions';
import type { WireDiagState } from '../../domain/wire';
import styles from './State.module.css';

interface InternalStateProps {
  d: WireDiagState;
}

/** 状态: the turn in progress, the proactive speech gate and what she is doing now, the raw /diag/state folded last. */
export function InternalState({ d }: InternalStateProps) {
  const { t } = useTranslation(['diag', 'common']);
  const copyRaw = useCopyRaw();
  const turn = fromTurnNow(d.turn);
  const live = turn?.phase != null && turn.phase !== 'ended' ? turn : null;
  const holds = gateHolds(d.gate);
  const raw = useMemo(() => JSON.stringify(d, null, 2), [d]);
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
        {live ? <PhaseStack turn={live} /> : <span className={styles.dim}>{turn ? t('state.ended') : t('state.noTurn')}</span>}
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
