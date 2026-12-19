import { useRouterState } from '@tanstack/react-router';
import { useDemo } from '../../shell/demo';
import { SettingsBody } from '../settings/Page';
import { FeatureBoard } from './Board';
import { FeatureList } from './List';

/** 功能: every plug-in on a canvas of sections and prerequisite wires, its details and own rows beside it; or as cards in a list
 *  (`?view=list`), each with its switch, facts and 细项 ». */
export function FeaturesPage() {
  const { demo } = useDemo();
  // A link to a plug-in or one of its rows opens the canvas with its details, where its rows are.
  const list = useRouterState({
    select: (s) => {
      const q = new URLSearchParams(s.location.searchStr);
      return q.get('view') === 'list' && !q.get('item');
    },
  });
  return <SettingsBody key={demo ?? 'none'} features board={list ? <FeatureList /> : <FeatureBoard />} />;
}
