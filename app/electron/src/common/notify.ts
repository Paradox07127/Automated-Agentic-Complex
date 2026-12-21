// A system notification's text and group and the main window route a click on it opens. Which cards become one is agentd's
// (daemon/stack_view.py), posting it StackSource's.
import { i18n } from './i18n.ts';
import { mainRoute, sessionsRoute } from './stack-cards.ts';

export type AnnounceKind = 'done' | 'waiting' | 'error' | 'brief' | 'reminder';

/** One system notification (SystemNotifier's `Announcement` with the sound its mode gives); `id` is its card's, for `withdraw`
 *  and `StackSource.notificationPath`. */
export interface SystemNote {
  id: string; kind: AnnounceKind; text: string; sound: boolean; sessionId: string | null; traceId: string | null; commitmentId: string | null;
}

/** The thread each kind's notifications group under. */
const SETTING_KEYS: Record<AnnounceKind, string> = {
  done: 'notify_done', waiting: 'notify_approval', error: 'notify_error', brief: 'notify_brief', reminder: 'notify_reminder',
};

/** Electron `Notification` options: `id` is the request identifier, `groupId` the thread identifier. */
export interface NoteContent { id: string; title: string; body: string; groupId: string; silent: boolean }

export function noteContent(note: SystemNote): NoteContent {
  return { id: note.id, title: i18n.t(`appCommon:notify.${note.kind}`), body: note.text, groupId: SETTING_KEYS[note.kind], silent: !note.sound };
}

/** `path` is StackSource.notificationPath's for the note; without it the decision trace, then the session, then the home
 *  page. The bubble's `openAnnouncement` step comes before this, in main/notify/system.ts. */
export function clickRoute(note: SystemNote, path: string | null): string {
  if (path !== null) return path;
  if (note.traceId !== null) return mainRoute('/diag', [['tab', 'turns'], ['turn', note.traceId]]);
  if (note.sessionId !== null) return sessionsRoute(note.sessionId);
  return '/home';
}
