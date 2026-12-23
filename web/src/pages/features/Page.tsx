import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { CAPABILITIES_QUERY } from '../../data/capabilities';
import { PageReads } from '../../features/fix';
import { ReadIssue } from '../../ui';
import { SettingsBody } from '../settings/Page';
import { FeatureBoard } from './Board';

export function FeaturesPage() {
  const { t } = useTranslation('settings');
  return (
    <PageReads>
      <ReadIssue q={useQuery(CAPABILITIES_QUERY)} what={t('featureBoard.reads')} />
      <SettingsBody features board={<FeatureBoard />} />
    </PageReads>
  );
}
