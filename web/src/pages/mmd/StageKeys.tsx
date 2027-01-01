import { useTranslation } from 'react-i18next';
import { DANCE_SHOTS, type DanceShot } from '../../../../protocol/ui-bridge/dances.mts';
import { Btn, IconBtn } from '../../ui';
import { GameSeg } from '../../ui/game';
import { SIDES, type Side, type StageSeen } from './stageView';
import styles from './StageKeys.module.css';

interface StageKeysProps {
  seen: StageSeen;
  /** The dance has a camera of its own. */
  hasOwn: boolean;
  /** Why the place cannot be kept now. */
  saveOff: string | null;
  onShot: (shot: DanceShot | null) => void;
  onSide: (side: Side) => void;
  onSave: () => void;
  onReset: () => void;
}

/** How the dance is seen, over the foot of its picture. */
export function StageKeys({ seen, hasOwn, saveOff, onShot, onSide, onSave, onReset }: StageKeysProps) {
  const { t } = useTranslation(['mmd', 'character']);
  return (
    <div className={styles.keys} data-stage-keys="">
      <GameSeg
        label={t('view.shot')}
        size="sm"
        width="auto"
        options={[...(hasOwn ? [{ value: 'own', label: t('view.shots.own') }] : []), ...DANCE_SHOTS.map((value) => ({ value, label: t(`view.shots.${value}`) }))]}
        value={seen.shot ?? 'own'}
        onChange={(v) => onShot(v === 'own' ? null : (v as DanceShot))}
      />
      <GameSeg label={t('view.side')} size="sm" width="auto" options={(Object.keys(SIDES) as Side[]).map((value) => ({ value, label: t(`view.sides.${value}`) }))} value={seen.side ?? ''} onChange={(v) => onSide(v as Side)} />
      <span className={styles.save}>
        <Btn size="sm" variant="primary" disabled={saveOff !== null} disabledReason={saveOff ?? ''} tip={t('view.saveTip')} onClick={onSave}>
          {t('view.save')}
        </Btn>
        {seen.moved && <IconBtn icon="look" label={t('character:stage.resetView')} onClick={onReset} />}
      </span>
    </div>
  );
}
