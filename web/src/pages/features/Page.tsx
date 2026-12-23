import { useTranslation } from 'react-i18next';
import { useDemo } from '../../shell/demo';
import { useCapabilitiesFailure } from '../../shell/plugins';
import { ErrBar } from '../../ui';
import { SettingsBody } from '../settings/Page';
import { FeatureBoard } from './Board';

export function FeaturesPage() {
  const { t } = useTranslation('settings');
  const { demo } = useDemo();
  const failure = useCapabilitiesFailure();
  const board = (
    <>
      {failure && <ErrBar message={t('featureBoard.capabilitiesFailed', { reason: failure.reason })} onRetry={failure.retry} />}
      <FeatureBoard />
    </>
  );
  return <SettingsBody key={demo ?? 'none'} features board={board} />;
}
