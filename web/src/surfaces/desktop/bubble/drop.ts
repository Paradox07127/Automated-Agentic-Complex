// 拖给角色: what a drop on her offers on its card, and what each choice sends.
import type { DropItem, SayRequest } from '../../../bridge';
import i18next from '../../../i18n';
import { MAX_MESSAGE } from '../../../../../protocol/ui-bridge/desktop.mts';

/** Several files, one or more folders, one link, one piece of text. */
export type DropKind = 'files' | 'folder' | 'link' | 'text';
/** The choices besides 问角色…, which every card has. */
export type DropAct = 'read' | 'analyze' | 'readPage' | 'explain' | 'translate';

/** agentd's `POST /agent/scopes` answer (workspace.py create_scope): the readable files, the folders, the rest. */
export interface DropScope {
  scope_id: string;
  files: unknown[];
  roots: unknown[];
  unsupported: Array<{ path: string }>;
}

/**
 * The card a drop gets, its choices in the row's order after 问角色… (the primary last); null for a drop with no card (several
 * kinds, files with folders, more than one link or text, a file she cannot read), which opens 快速输入 as before.
 * `scope` is agentd's over the dropped files, null without one; `agent`: her engine opens files and pages, which the file, folder and
 * page choices need; `web`: web access is not off, which 读网页 needs.
 */
export function dropChoices(items: DropItem[], scope: DropScope | null, agent: boolean, web: boolean): { kind: DropKind; acts: DropAct[] } | null {
  const kinds = new Set(items.map((i) => i.kind));
  if (kinds.size !== 1) return null;
  if (kinds.has('url')) return items.length === 1 ? { kind: 'link', acts: agent && web ? ['readPage'] : [] } : null;
  if (kinds.has('text')) return items.length === 1 ? { kind: 'text', acts: ['translate', 'explain'] } : null;
  if (!agent) return { kind: 'files', acts: [] };
  if (!scope || scope.unsupported.length > 0 || (scope.roots.length > 0 && scope.files.length > 0)) return null;
  return { kind: scope.roots.length > 0 ? 'folder' : 'files', acts: ['analyze', 'read'] };
}

/** The `/say` request of `act` on the dropped `items`, with the scope over them for a file or folder. */
export function dropSayOf(act: DropAct, kind: DropKind, items: DropItem[], scopeId: string | null): SayRequest {
  const item = items[0];
  const url = item?.kind === 'url' ? item.url : '';
  const text = item?.kind === 'text' ? item.text : '';
  const r: SayRequest =
    act === 'explain' || act === 'translate'
      ? { text: i18next.t(`surfaces:quickInput.instruction.${act}`), quote: { text: [...text].slice(0, MAX_MESSAGE).join(''), app: null, dropped: true } }
      : act === 'readPage'
        ? { text: i18next.t('surfaces:bubble.drop.say.readPage', { url }), read_url: url }
        : { text: i18next.t(`surfaces:bubble.drop.say.${act}${kind === 'folder' ? 'Folder' : ''}`), ...(scopeId && { scope_id: scopeId }) };
  return { ...r, text: [...r.text].slice(0, MAX_MESSAGE).join('') };
}
