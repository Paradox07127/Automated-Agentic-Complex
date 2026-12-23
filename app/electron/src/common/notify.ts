import { i18n } from './i18n.ts';
import { mainRoute, sessionsRoute } from './stack-cards.ts';

export type AnnounceKind = 'done' | 'waiting' | 'error' | 'brief' | 'reminder';

export interface SystemNote {
  id: string; kind: AnnounceKind; text: string; sound: boolean; sessionId: string | null; traceId: string | null; commitmentId: string | null;
}

const SETTING_KEYS: Record<AnnounceKind, string> = {
  done: 'notify_done', waiting: 'notify_approval', error: 'notify_error', brief: 'notify_brief', reminder: 'notify_reminder',
};

export interface NoteContent { id: string; title: string; body: string; groupId: string; silent: boolean }

export function noteContent(note: SystemNote): NoteContent {
  return { id: note.id, title: i18n.t(`appCommon:notify.${note.kind}`), body: note.text, groupId: SETTING_KEYS[note.kind], silent: !note.sound };
}

export function clickRoute(note: SystemNote, path: string | null): string {
  if (path !== null) return path;
  if (note.traceId !== null) return mainRoute('/diag', [['tab', 'turns'], ['turn', note.traceId]]);
  if (note.sessionId !== null) return sessionsRoute(note.sessionId);
  return '/home';
}
