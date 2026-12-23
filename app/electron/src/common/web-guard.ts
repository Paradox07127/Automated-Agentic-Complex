// What a page may navigate to and which edit menu it gets, and the lines of its `ui.log`.
import { i18n } from './i18n.ts';

/** Whether `url` is on the pages' own scheme and host. */
export function navigationAllowed(url: string, origin: string): boolean {
  if (!URL.canParse(url)) return false;
  const u = new URL(url), o = new URL(origin);
  return u.protocol === o.protocol && u.host === o.host;
}

/** Only these go to the system browser. */
export function externalUrl(url: string): boolean {
  return /^https?:/i.test(url);
}

export interface EditItem { role: 'cut' | 'copy' | 'paste'; label: string; enabled: boolean }

/** The menu in a text field, or over selected text (`[data-selectable]`); none elsewhere. */
export function editMenu(p: { isEditable: boolean; selectionText: string; editFlags: { canCut: boolean; canCopy: boolean; canPaste: boolean } }): EditItem[] {
  const copy: EditItem = { role: 'copy', label: i18n.t('menus:app.copy'), enabled: p.editFlags.canCopy };
  if (p.isEditable) return [{ role: 'cut', label: i18n.t('menus:app.cut'), enabled: p.editFlags.canCut }, copy, { role: 'paste', label: i18n.t('menus:app.paste'), enabled: p.editFlags.canPaste }];
  return p.selectionText === '' ? [] : [copy];
}

/** `ui.log`'s limits. */
export const WEB_LOG = { maxMessage: 4096, perMinute: 60, maxFileBytes: 1 << 20 } as const;

/** One page's error lines: `ISO time<TAB>surface<TAB>#fragment<TAB>message<TAB>stack`, line breaks written as `\n`. */
export class WebErrorLog {
  private readonly surface: string;
  private readonly write: (line: string) => void;
  private windowStart: number | null = null;
  private accepted = 0;
  private dropped = 0;

  constructor(surface: string, write: (line: string) => void) {
    this.surface = surface;
    this.write = write;
  }

  /** `text` is `message\nstack`; `at` in epoch ms. At most `perMinute` a minute are written; the count of the ones over it is
   *  written once when the next minute's first arrives. */
  record(text: string, fragment: string, at: number): void {
    if (this.windowStart !== null && at - this.windowStart < 60_000) {
      if (this.accepted >= WEB_LOG.perMinute) {
        this.dropped += 1;
        return;
      }
    } else {
      if (this.dropped > 0) this.line(at, fragment, `dropped ${this.dropped} web errors over ${WEB_LOG.perMinute} a minute`, '');
      this.windowStart = at;
      this.accepted = 0;
      this.dropped = 0;
    }
    this.accepted += 1;
    const [message = '', ...stack] = (text.length > WEB_LOG.maxMessage ? `${text.slice(0, WEB_LOG.maxMessage)}…` : text).split('\n');
    this.line(at, fragment, message, stack.join('\n'));
  }

  private line(at: number, fragment: string, message: string, stack: string): void {
    const field = (s: string) => s.replaceAll('\t', ' ').replaceAll('\r', '').replaceAll('\n', '\\n');
    this.write(`${[new Date(at).toISOString(), this.surface, `#${fragment}`, message, stack].map(field).join('\t')}\n`);
  }
}
