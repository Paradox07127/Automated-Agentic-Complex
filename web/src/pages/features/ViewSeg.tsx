import { useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { GameSeg } from '../../ui/game';
import styles from './ViewSeg.module.css';

export type FeaturesView = 'canvas' | 'list';

/** 画布 / 列表 in the top bar; the list is `?view=list`, so a link or a reload keeps it. */
export function ViewSeg({ view }: { view: FeaturesView }) {
  const { t } = useTranslation('settings');
  const navigate = useNavigate();
  const pick = (v: string) =>
    void navigate({
      to: '.',
      // A linked feature opens the canvas (FeaturesPage); 列表 leaves it.
      search: (prev: Record<string, unknown>) => ({
        ...prev,
        view: v === 'list' ? 'list' : undefined,
        ...(v === 'list' && { item: undefined }),
      }),
      replace: true,
    });
  return (
    <span className={styles.view}>
      <GameSeg
        size="sm"
        width={128}
        label={t('featureBoard.view.label')}
        value={view}
        options={[
          { value: 'canvas', label: t('featureBoard.view.canvas') },
          { value: 'list', label: t('featureBoard.view.list') },
        ]}
        onChange={pick}
      />
    </span>
  );
}
