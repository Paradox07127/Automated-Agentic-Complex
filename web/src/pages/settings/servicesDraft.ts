import { labelOf } from './registry';
import { useQueryClient } from '@tanstack/react-query';
import type { ServiceId, ServiceRecord } from '../../../../protocol/ui-bridge/shell.mts';
import { joinCommand, serviceProblem } from '../../../../protocol/ui-bridge/services.mts';
import { getBridge } from '../../bridge';
import { reread } from '../../data/queryClient';
import type { ServicesSaveResult } from '../../bridge/services';
import { bridgeFailure, failureLine } from '../../domain/errorText';
import i18next from '../../i18n';
import { settled } from '../../shell/toast';
import { cleanApiUrl, cleanPath, INVISIBLE_CHARS } from './cleanInput';
import { useSettings } from './ctx';

/** The command field as argv: whitespace splits, a quoted span stays whole and loses its quotes. */
function splitCommand(text: string): string[] {
  const cleaned = text.replace(INVISIBLE_CHARS, '').replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let has = false;
  for (const ch of cleaned) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has) out.push(cur);
  return out;
}

export const serviceName = (id: ServiceId): string => labelOf(serviceRow(id));

/** The card's row id. */
export const serviceRow = (id: ServiceId) => `svc_${id}`;

/** A record as the card's fields hold it: the command as typed. */
export type ServiceDraft = Omit<ServiceRecord, 'command'> & { command: string };

export const draftOf = (r: ServiceRecord): ServiceDraft => ({ ...r, command: joinCommand(r.command) });

/** What a draft saves: the fields cleaned of copy-paste noise, the command as argv, in one key order. */
export function recordOf(d: ServiceDraft, id?: ServiceId): ServiceRecord {
  return { mode: d.mode, url: cleanApiUrl(d.url, id ?? ''), command: splitCommand(d.command), cwd: cleanPath(d.cwd) };
}

/** The field that keeps a service's record from being saved, and why; null when it can be. */
export function problem(d: ServiceRecord): ['url' | 'command', string] | null {
  const p = serviceProblem(d);
  return p && [p[0], i18next.t(`appCommon:config.service.${p[1]}`)];
}

/** A field the check or the shell refused, with its reason. */
export interface ServiceRejected { field: string; message: string }

type ServiceApplied =
  | { ok: true; record: ServiceRecord; tokenCleared: boolean }
  /** `message` null: the user declined the shell's confirm. */
  | { ok: false; message: string | null; rejected?: ServiceRejected };

export async function applyService(id: ServiceId, draft: ServiceDraft): Promise<ServiceApplied> {
  const record = recordOf(draft, id);
  const fail = (why: string, rejected?: ServiceRejected): ServiceApplied => ({ ok: false, message: i18next.t('settings:services.notSaved', { name: serviceName(id), why }), rejected });
  const bad = problem(record);
  if (bad) return fail(bad[1], { field: bad[0], message: bad[1] });
  let r: ServicesSaveResult;
  try {
    r = await getBridge().services.save(id, record);
  } catch (e) {
    const { code, detail } = bridgeFailure(e);
    return fail(code ? failureLine({ code, detail: detail ?? undefined }) : i18next.t('settings:services.noReply'));
  }
  if (r.ok) return { ok: true, record, tokenCleared: r.ttsTokenCleared === true };
  if (r.error === 'declined') return { ok: false, message: null };
  if (r.error === 'invalid_record') return fail(r.message, { field: r.field, message: r.message });
  if (r.error === 'disk_full') return fail(failureLine({ code: r.error }));
  return fail(i18next.t(`settings:services.saveReason.${r.error}`));
}

/** Saves a service's record for every place that shows it, and says why it was refused or that its token went with the old address. */
export function useSaveService(): (id: ServiceId, draft: ServiceDraft) => Promise<ServiceApplied> {
  const { model } = useSettings();
  const qc = useQueryClient();
  return async (id, draft) => {
    const r = await applyService(id, draft);
    if (r.ok) {
      settled([serviceRow(id)]);
      await reread(qc, { queryKey: ['settings', 'services'] });
      if (r.tokenCleared) model.notify({ message: i18next.t(r.record.mode === 'off' ? 'settings:services.tokenRemoved' : 'settings:services.tokenCleared', { name: serviceName(id) }), severity: 'warning' });
    } else if (r.message) model.notify({ message: r.message, severity: 'danger', about: [serviceRow(id)] });
    return r;
  };
}

export function useCredentialAsk(): (id: ServiceId, onConfirm: () => Promise<unknown>) => void {
  const { model } = useSettings();
  return (id, onConfirm) =>
    model.ask({
      title: i18next.t('settings:services.leave.title', { name: serviceName(id) }),
      danger: true,
      alarm: i18next.t(id === 'motion' || id === 'mocap' ? 'settings:services.leave.keepsToken' : 'settings:services.leave.warning'),
      confirmLabel: i18next.t('settings:services.leave.confirm'),
      onConfirm: async () => void (await onConfirm()),
    });
}
