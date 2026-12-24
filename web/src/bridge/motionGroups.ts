// `GET /characters/<id>/motion-groups` (C6): the pools her motions are drawn from, with the clips her pack put in each.
import { get, seg } from './agentd';
import type { MotionGroupsResponse } from './agentd-routes.generated';

export type MotionGroups = MotionGroupsResponse;

export const motionGroups = (character: string) => get<MotionGroups>(`/characters/${seg(character)}/motion-groups`);
