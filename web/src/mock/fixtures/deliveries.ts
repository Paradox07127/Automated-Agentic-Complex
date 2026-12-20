import type { Delivery, Review } from '../../domain';
import { fromDelivery, fromDeliveryReview } from '../../domain/adapt';
import { WIRE_DELIVERIES } from './wire/work';

/** `personal_deliveries`. Timestamps only move forward: produced ≤ presented ≤ viewed ≤ decided. */
export const DELIVERIES: Delivery[] = WIRE_DELIVERIES.map(fromDelivery);

/** Deliveries still waiting for accept / reject (produced, presented or viewed). */
export const REVIEWS: Review[] = DELIVERIES.filter((d) => d.decided_at === null).map((d) => fromDeliveryReview(d, undefined));
