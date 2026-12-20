import { DELIVERIES, pick } from '../../mock/fixtures';
import { DLV_T4_V1 } from '../../mock/fixtures/ids';
import type { ArtifactListProps } from './ArtifactList';

export const ArtifactListDemos: Array<{ name: string; props: ArtifactListProps }> = [
  { name: 'rows', props: { artifacts: pick(DELIVERIES, DLV_T4_V1).artifacts } },
];
