// `GET /characters/<id>/motion-groups` (C6): agentd's proposals of which clips join which pool, for the current character only.
import { get, seg } from './agentd';
import type { MotionGroupsResponse } from './agentd-routes.generated';

/** Every clip of the graph is in exactly one of a pack pool, a proposal, a rejected list, `excluded` or `unclassified`.
 *  A proposal's `why` names the rule (e.g. `token:dialog_single`); `reason` names the rule that refused or excluded the clip (e.g. `no_return`, `battle`). */
export type MotionGroups = MotionGroupsResponse;

export const motionGroups = (character: string) => get<MotionGroups>(`/characters/${seg(character)}/motion-groups`);
