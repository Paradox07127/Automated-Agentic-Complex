import type { Approval, PendingItem } from '../../domain';
import { fromApproval, fromDelivery, fromInteraction } from '../../domain/adapt';
import { NOW } from './clock';
import { WIRE_APPROVALS, WIRE_DELIVERIES, WIRE_INTERACTIONS } from './wire/work';

/** `/approvals` read at NOW; order is deliberately mixed, `sortPending` orders it. */
export const APPROVALS: Approval[] = WIRE_APPROVALS.map((a) => fromApproval(a, NOW));

export const QUESTIONS = WIRE_INTERACTIONS.map((q) => fromInteraction(q, NOW));

export const DELIVERIES = WIRE_DELIVERIES.map(fromDelivery);

export const PENDING: PendingItem[] = [...QUESTIONS, ...APPROVALS];
