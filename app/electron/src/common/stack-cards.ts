import { baseName } from '../../../../protocol/ui-bridge/values.mts';
import { i18n } from './i18n.ts';
import { oneOf } from './json.ts';
import type { Plugins } from './plugins.ts';
import type { VoiceHint } from './push-to-talk.ts';

type Json = Record<string, unknown>;

export type DropItem = { kind: 'file'; path: string } | { kind: 'url'; url: string } | { kind: 'text'; text: string };
export type HandedItem = Exclude<DropItem, { kind: 'file' }> | { kind: 'file'; path: string; handle: string };

export function mainRoute(path: string, items: [string, string][]): string {
  const query = items.map(([name, value]) => `${name}=${[...value].map((c) => (/[A-Za-z0-9!$'()*,\-./:;?@_~]/.test(c) ? c
    : encodeURIComponent(c))).join('')}`);
  return query.length === 0 ? path : `${path}?${query.join('&')}`;
}

export const sessionsRoute = (id: string): string => mainRoute('/tasks', [['sel', id], ['focus', `task-${id}`]]);

/** Where the reminders are listed with these plug-ins running. */
export const remindersRoute = (on: Pick<Plugins, 'personal_agent' | 'daily_brief'>): string =>
  (on.personal_agent ? '/tasks?tab=sched' : on.daily_brief ? '/overview?focus=reminders' : '/home');

export const VOICE_HINT_ID = 'voice-hint';

export function voiceCard(hint: VoiceHint): Json {
  const card: Json = { id: VOICE_HINT_ID, kind: 'notice', variant: 'voice' };
  if (hint.kind === 'listening') Object.assign(card, { phase: 'listening', title: i18n.t('appCommon:cards.voice.listening') });
  else if (hint.kind === 'sent') Object.assign(card, { phase: 'sent', title: i18n.t('appCommon:cards.voice.sent'), text: hint.text });
  else if (hint.kind === 'discarded') Object.assign(card, { phase: 'discarded', title: i18n.t('appCommon:cards.voice.discarded'), text: hint.reason });
  else if (hint.kind === 'downloadAsk') Object.assign(card, { phase: 'download_ask', title: i18n.t('appCommon:cards.voice.downloadAsk'),
    text: hint.source === 'apple' ? i18n.t('appCommon:cards.voice.appleSource')
      : i18n.t('appCommon:cards.voice.sizeSource', { size: baseSize(hint.bytes ?? 0), source: hint.source.split(', ').map((host) => BASE_SOURCES[host] ?? host).join(' / ') }) });
  else if (hint.kind === 'downloading') Object.assign(card, { phase: 'downloading', title: i18n.t('appCommon:cards.voice.downloading'), fraction: hint.fraction,
    received_mb: hint.receivedMB, total_mb: hint.totalMB });
  else if (hint.kind === 'downloaded') Object.assign(card, { phase: 'downloaded', title: i18n.t('appCommon:cards.voice.downloaded'), text: i18n.t('appCommon:cards.voice.downloadedText') });
  else if (hint.kind === 'downloadFailed') Object.assign(card, { phase: 'download_failed', title: i18n.t('appCommon:cards.voice.downloadFailed'), text: hint.reason });
  else Object.assign(card, { phase: 'mic_denied', title: i18n.t('appCommon:cards.voice.micDenied'), text: i18n.t('appCommon:cards.voice.micDeniedText') });
  return card;
}

export const VOICE_BASE_ID = 'voice-base';

/** The first part of agentd's failure reason (voice/base_model.py State.reason). */
const BASE_FAILURES = ['disk_space', 'download', 'sha256', 'unpack'] as const;

const BASE_SOURCES: Record<string, string> = { 'huggingface.co': 'Hugging Face', 'github.com': 'GitHub' };

const baseSize = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);

export function voiceBaseCard(wire: unknown): Json | null {
  const v = typeof wire === 'object' && wire !== null
    ? wire as { reason?: unknown; fraction?: unknown; bytes_total?: unknown; sources?: unknown; retired?: unknown } : {};
  if (v.reason === 'breeze_model_absent') {
    return { id: VOICE_BASE_ID, kind: 'notice', variant: 'voice', phase: 'download_ask', engine: 'breeze',
      title: i18n.t('appCommon:cards.breeze.ask'), text: i18n.t('appCommon:cards.breeze.askText') };
  }
  if (v.reason === 'base_absent') {
    const bytes = typeof v.bytes_total === 'number' ? v.bytes_total : 0;
    const sources = Array.isArray(v.sources) ? v.sources.map((s) => BASE_SOURCES[String(s)] ?? String(s)) : [];
    return { id: VOICE_BASE_ID, kind: 'notice', variant: 'voice', phase: 'download_ask', title: i18n.t('appCommon:cards.base.ask'),
      text: i18n.t(v.retired === true ? 'appCommon:cards.base.askTextRetired' : 'appCommon:cards.base.askText', { size: baseSize(bytes), sources: sources.join(i18n.t('appCommon:listSeparator')) }) };
  }
  if (v.reason === 'base_downloading') {
    return { id: VOICE_BASE_ID, kind: 'notice', variant: 'voice', phase: 'downloading', title: i18n.t('appCommon:cards.base.downloading'),
      text: i18n.t('appCommon:cards.base.downloadingText'), fraction: typeof v.fraction === 'number' ? v.fraction : 0 };
  }
  if (typeof v.reason === 'string' && v.reason.startsWith('base_failed:')) {
    const [why, detail] = v.reason.slice('base_failed:'.length).split(':');
    return { id: VOICE_BASE_ID, kind: 'notice', variant: 'voice', phase: 'download_failed', title: i18n.t('appCommon:cards.base.failed'),
      text: why === 'import_missing' ? i18n.t('appCommon:cards.base.importMissing', { count: Number(detail) })
        : i18n.t(oneOf(BASE_FAILURES, why!) ? `appCommon:cards.base.failures.${why}` : 'appCommon:downloadError') };
  }
  return null;
}

export function dropItems(items: HandedItem[]): Record<string, string>[] {
  return items.map((i): Record<string, string> => (i.kind === 'file' ? { kind: 'file', path: i.path, name: baseName(i.path),
    handle: i.handle }
    : i.kind === 'url' ? { kind: 'url', url: i.url } : { kind: 'text', text: i.text }));
}
