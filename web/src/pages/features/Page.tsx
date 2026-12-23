import { useTranslation } from 'react-i18next';
import { useCapabilitiesFailure } from '../../data/capabilities';
import { ErrBar } from '../../ui';
import { SettingsBody } from '../settings/Page';
import { FeatureBoard } from './Board';

export function FeaturesPage() {
  const { t } = useTranslation('settings');
  const failure = useCapabilitiesFailure();
  const board = (
    <>
      {failure && <ErrBar message={t('featureBoard.capabilitiesFailed', { reason: failure.reason })} onRetry={failure.retry} />}
      <FeatureBoard />
    </>
  );
  return <SettingsBody features board={board} />;
}
