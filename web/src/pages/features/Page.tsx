import { useRouterState } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { useDemo } from '../../shell/demo';
import { useCapabilitiesFailure } from '../../shell/plugins';
import { ErrBar } from '../../ui';
import { SettingsBody } from '../settings/Page';
import { FeatureBoard } from './Board';
import { FeatureList } from './List';

/** 功能: every plug-in on a canvas of sections and prerequisite wires, its details and own rows beside it; or as cards in a list
 *  (`?view=list`), each with its switch, facts and 细项 ». */
export function FeaturesPage() {
  const { t } = useTranslation('settings');
  const { demo } = useDemo();
  const failure = useCapabilitiesFailure();
  // A link to a plug-in or one of its rows opens the canvas with its details, where its rows are.
  const list = useRouterState({
    select: (s) => {
      const q = new URLSearchParams(s.location.searchStr);
      return q.get('view') === 'list' && !q.get('item');
    },
  });
  const board = (
    <>
      {failure && <ErrBar message={t('featureBoard.capabilitiesFailed', { reason: failure.reason })} onRetry={failure.retry} />}
      {list ? <FeatureList /> : <FeatureBoard />}
    </>
  );
  return <SettingsBody key={demo ?? 'none'} features board={board} />;
}
