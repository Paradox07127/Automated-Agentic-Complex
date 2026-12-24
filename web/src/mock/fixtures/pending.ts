import type { Approval, PendingItem } from '../../domain';
import { fromApproval, fromInteraction } from '../../domain/adapt';
import { NOW } from './clock';
import { WIRE_APPROVALS, WIRE_INTERACTIONS } from './wire/work';

/** `/approvals` read at NOW; order is deliberately mixed, `sortPending` orders it. */
export const APPROVALS: Approval[] = WIRE_APPROVALS.map((a) => fromApproval(a, NOW));

export const QUESTIONS = WIRE_INTERACTIONS.map(fromInteraction);

export const PENDING: PendingItem[] = [...QUESTIONS, ...APPROVALS];
