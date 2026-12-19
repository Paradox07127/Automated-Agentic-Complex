import { useRouterState } from '@tanstack/react-router';
import { useDemo } from '../../shell/demo';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { SettingsBody } from '../settings/Page';
import { FeatureBoard } from './Board';
import { ViewSeg } from './ViewSeg';

/** 功能: every plug-in on a canvas of sections and prerequisite wires, its details and own rows beside it; or as cards in a list
 *  (`?view=list`), each with its switch, state, 打开 and 细项. */
export function FeaturesPage() {
  const { demo } = useDemo();
  const list = useRouterState({ select: (s) => new URLSearchParams(s.location.searchStr).get('view') === 'list' });
  return (
    <>
      {list && <PageHeaderSlot right={<ViewSeg view="list" />} />}
      <SettingsBody key={demo ?? 'none'} features board={list ? undefined : <FeatureBoard />} />
    </>
  );
}
