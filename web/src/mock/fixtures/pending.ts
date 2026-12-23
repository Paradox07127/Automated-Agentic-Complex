import type { Approval, PendingItem } from '../../domain';
import { fromApproval, fromDelivery, fromDeliveryReview, fromInteraction } from '../../domain/adapt';
import { NOW } from './clock';
import { WIRE_APPROVALS, WIRE_DELIVERIES, WIRE_INTERACTIONS } from './wire/work';

/** `/approvals` read at NOW; order is deliberately mixed, `sortPending` orders it. */
export const APPROVALS: Approval[] = WIRE_APPROVALS.map((a) => fromApproval(a, NOW));

export const QUESTIONS = WIRE_INTERACTIONS.map((q) => fromInteraction(q, NOW));

export const DELIVERIES = WIRE_DELIVERIES.map(fromDelivery);

/** Deliveries still waiting for accept / reject. */
const REVIEWS = DELIVERIES.filter((d) => d.decided_at === null).map((d) => fromDeliveryReview(d, undefined));

export const PENDING: PendingItem[] = [...QUESTIONS, ...APPROVALS, ...REVIEWS];
