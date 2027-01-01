import { useTranslation } from 'react-i18next';
import { DANCE_FOV, type DanceView } from '../../../../protocol/ui-bridge/dances.mts';
import { Btn, SRow, SRowCompactScope, Switch } from '../../ui';
import { SettleSlider } from '../settings/SettleSlider';
import type { StageSeen } from './stageView';
import styles from './Panel.module.css';

interface CameraPanelProps {
  seen: StageSeen;
  /** Whether she is seen through the camera the dance has, as saved; null when it has none. */
  own: boolean | null;
  saved: DanceView | undefined;
  editOff: string | null;
  onOwn: (on: boolean) => void;
  onFov: (fov: number) => void;
  /** The slider rests at `fov`; resolves false when the stage is not seen at it any more. */
  onFovRest: (fov: number) => Promise<boolean>;
  onForget: () => void;
}

/** What the dance is seen through, and the place kept for it. */
export function CameraPanel({ seen, own, saved, editOff, onOwn, onFov, onFovRest, onForget }: CameraPanelProps) {
  const { t } = useTranslation(['mmd', 'common']);
  const through = seen.shot === null ? 'own' : saved && !seen.moved ? 'kept' : 'follow';
  const spot = saved && t('view.spotIs', { shot: t(`view.shots.${saved.shot}`), fov: Math.round(saved.fov) });
  return (
    <SRowCompactScope desc="under">
      <div className={styles.panel}>
        <SRow id="dance-view-now" title={t('view.now')} desc={t(`view.nowDesc.${through}`)} control={<b className={styles.now}>{t(`view.nowIs.${through}`)}</b>} />
        {own !== null && (
          <SRow
            id="dance-view-own"
            title={t('view.useOwn')}
            desc={t(own ? 'view.useOwnOn' : 'view.useOwnOff')}
            control={<Switch label={t('view.useOwn')} checked={own} disabled={editOff !== null} disabledReason={editOff ?? ''} onChange={onOwn} />}
          />
        )}
        <SRow
          id="dance-view-fov"
          title={t('view.fov')}
          desc={t('view.fovDesc')}
          disabled={seen.shot === null}
          disabledReason={t('view.fovOwn')}
          control={
            <SettleSlider
              label={t('view.fov')}
              value={seen.fov}
              min={DANCE_FOV.min}
              max={DANCE_FOV.max}
              step={1}
              defaultValue={DANCE_FOV.rest}
              unit="°"
              disabled={seen.shot === null}
              disabledReason={t('view.fovOwn')}
              onDrag={onFov}
              onSettle={onFovRest}
            />
          }
        />
        <SRow
          id="dance-view-spot"
          title={t('view.spot')}
          desc={spot ? t(own ? 'view.spotWaits' : 'view.spotUsed', { spot }) : t('view.spotNone')}
          control={
            <Btn size="sm" disabled={!saved} disabledReason={t('view.spotNone')} onClick={onForget}>
              {t('common:actions.resetToDefault')}
            </Btn>
          }
        />
      </div>
    </SRowCompactScope>
  );
}
