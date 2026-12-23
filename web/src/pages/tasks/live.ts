// Page clock and delivery receipts.
import { useCallback, useEffect, useRef, useState } from 'react';
import { AgentdCallError, post, seg } from '../../bridge/agentd';
import { deliveryReceipt, fromDelivery, type Delivery, type WireDelivery } from '../../domain';
import { appNow } from '../../bridge/clock';

/** Wall clock, re-read every 30 s while the window shows; the fake bridge freezes it at the fixtures' NOW. */
export function useClock(): number {
  const [now, setNow] = useState(appNow);
  useEffect(() => {
    if (!window.agenticComplex) return;
    let id: ReturnType<typeof setInterval> | undefined;
    const sync = () => {
      clearInterval(id);
      if (document.hidden) return;
      setNow(Date.now());
      id = setInterval(() => setNow(Date.now()), 30_000);
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);
  return now;
}

/**
 * Sends a delivery's presented and viewed receipts, once. Every receipt raises the delivery's revision, so the second uses
 * the first's reply; `onDelivery` gets each reply. A 409 (the row changed elsewhere) runs `onConflict` and may be sent once more.
 */
export function useReceipts(deliveries: readonly Delivery[], onDelivery: (d: Delivery) => void, onConflict: () => void) {
  const latest = useRef({ deliveries, onDelivery, onConflict });
  latest.current = { deliveries, onDelivery, onConflict };
  /** Sends left per delivery; 2 when absent. */
  const left = useRef(new Map<string, number>());
  return useCallback(async (id: string) => {
    let d = latest.current.deliveries.find((x) => x.id === id);
    const tries = left.current.get(id) ?? 2;
    if (!d || d.redacted || tries === 0) return;
    left.current.set(id, 0);
    const sent = (r: { delivery: WireDelivery }) => {
      d = fromDelivery(r.delivery);
      latest.current.onDelivery(d);
    };
    try {
      if (d.presented_at == null) sent(await post(`/agent/deliveries/${seg(id)}/presented`, deliveryReceipt(d)));
      if (d.viewed_at == null) sent(await post(`/agent/deliveries/${seg(id)}/viewed`, deliveryReceipt(d)));
    } catch (e) {
      if (!(e instanceof AgentdCallError && e.status === 409)) return;
      left.current.set(id, tries - 1);
      if (tries > 1) latest.current.onConflict();
    }
  }, []);
}
