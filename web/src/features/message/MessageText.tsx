import { Fragment, memo, useMemo, useRef, useState, type ReactNode } from 'react';
import i18next from '../../i18n';
import { unmasked } from '../../i18n/unmask';
import { drawn, type MarkdownLook, words } from '../markdown/Markdown';
import { Formula } from '../markdown/Formula';
import { fenceFlips, lineUrl, parseBlocks } from '../markdown/parse';
import { MessageCode } from './MessageCode';
import { ConfirmCtx, LinkCard, LinkConfirm, MessageImage, MessageLink, webUrl } from './LinkConfirm';
import styles from './Message.module.css';

/** The only pictures that load: the app's CSP allows no other source. */
const PICTURE = /^(?:data:image\/|blob:|agentic-complex-ui:)/i;

/** A message whose links and pictures stay their words: the desktop bubble's, and a link's own label. */
const STILL: MarkdownLook = {
  codeClass: styles.kw!,
  tableClass: styles.messageTable!,
  ruleClass: styles.messageRule,
  link: (of) => <span>{words(of, STILL)}</span>,
  image: (_src, alt) => alt,
  url: (url) => url,
  keyCap: (id) => `{key:${id}}`,
  code: (code) => <pre className={styles.messageCode}><code>{code}</code></pre>,
  text: (text) => <div>{words(text, STILL)}</div>,
  heading: (_level, text) => <strong className={styles.messageHeading}>{words(text, STILL)}</strong>,
  quote: (_tone, lines) => <blockquote>{words(lines.join('\n'), STILL)}</blockquote>,
};

/** A message in the main window; `ARRIVING` has no copy buttons yet. */
const inWindow = (over: Partial<MarkdownLook>): MarkdownLook => {
  const look: MarkdownLook = {
    ...STILL,
    link: (of, href) => {
      const url = webUrl(href);
      return url ? <MessageLink url={url}>{words(of, STILL)}</MessageLink> : <span>{words(of, look)}</span>;
    },
    image: (src, alt) => {
      const url = webUrl(src);
      return PICTURE.test(src) ? <MessageImage src={src} alt={alt} /> : url ? <LinkCard url={url} /> : alt;
    },
    url: (text) => {
      const url = webUrl(text);
      return url ? <MessageLink url={url}>{text}</MessageLink> : text;
    },
    text: (text) => paragraph(text, look),
    heading: (_level, text) => <strong className={styles.messageHeading}>{words(text, look)}</strong>,
    quote: (_tone, lines) => <blockquote>{words(lines.join('\n'), look)}</blockquote>,
    ...over,
  };
  return look;
};
const LIVE = inWindow({ code: (code) => <MessageCode code={code} /> });
const ARRIVING = inWindow({});

/** A paragraph; an address alone on its line is a card. */
function paragraph(text: string, look: MarkdownLook) {
  const out: ReactNode[] = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length > 0) out.push(<div key={out.length}>{words(run.join('\n'), look)}</div>);
    run = [];
  };
  for (const line of text.split('\n')) {
    const url = webUrl(lineUrl(line) ?? '');
    if (!url) {
      run.push(line);
      continue;
    }
    flush();
    out.push(<LinkCard key={out.length} url={url} />);
  }
  flush();
  return <>{out}</>;
}

const MATH_FENCE = /^\s*```math\s*(?:\n|$)/;

/** A reply's last paragraph still arriving, as one inline run; what lies between fences stays plain, so an open fence makes
 *  no link or picture. A formula shows once it is whole. */
function arriving(text: string, look: MarkdownLook, cut: number) {
  const out: ReactNode[] = [];
  let open = false;
  let from = 0;
  let at = 0;
  const take = (end: number) => {
    const part = text.slice(from, end);
    const [block] = open && MATH_FENCE.test(part) ? parseBlocks(part) : [];
    out.push(
      <Fragment key={`s${cut}-${from}`}>
        {block ? block.kind === 'math' && <Formula tex={block.text} display source={block.source} /> : open ? part : words(part, look, end === text.length)}
      </Fragment>,
    );
    from = end;
  };
  for (const line of text.split('\n')) {
    if (fenceFlips(line, open)) {
      take(open ? at + line.length : at);
      open = !open;
    }
    at += line.length + 1;
  }
  take(text.length);
  return out;
}

/** Where a reply still arriving settles: its last blank line, or -1 when it has none or a fence before it is still open. */
function settledAt(text: string) {
  const cut = text.lastIndexOf('\n\n');
  return text.slice(0, Math.max(cut, 0)).split('\n').reduce((open, line) => open !== fenceFlips(line, open), false) ? -1 : cut;
}

type Settled = { head: string; look: MarkdownLook; nodes: ReactNode[] };
/** The settled part messageBlocks() last drew for a caller without its own, so each new piece reads only what is still arriving. */
const shared: { current: Settled | null } = { current: null };

/** A reply still arriving: the settled paragraphs drawn as blocks, the rest as it arrives. */
function streamed(text: string, look: MarkdownLook, last: { current: Settled | null }) {
  const cut = settledAt(text);
  if (cut < 0) return arriving(text, look, 0);
  const head = text.slice(0, cut);
  if (last.current?.head !== head || last.current.look !== look) last.current = { head, look, nodes: drawn(head, look) };
  return [...last.current.nodes, ...arriving(text.slice(cut), look, cut)];
}

/** A reply's blocks; while it streams, its last paragraph is one inline run. Without `live` links and images stay words.
 *  `last` keeps the settled part between calls; a caller that streams beside another passes its own. */
export function messageBlocks(text: string, streaming?: boolean, live = true, last = shared) {
  text = unmasked(text.replace(/\r\n?/g, '\n'));
  return streaming ? streamed(text, live ? ARRIVING : STILL, last) : drawn(text, live ? LIVE : STILL);
}

export const MessageText = memo(function MessageText({ text, streaming }: { text: string; streaming?: boolean }) {
  // unmasked() reads in the display language.
  const last = useRef<Settled | null>(null);
  const nodes = useMemo(() => messageBlocks(text, streaming, true, last), [text, streaming, i18next.language]);
  const [confirm, setConfirm] = useState<URL | null>(null);
  return (
    <ConfirmCtx.Provider value={setConfirm}>
      <div className={styles.text} aria-live={streaming ? 'polite' : undefined}>
        {nodes}
        {streaming && <span className={styles.cursor} aria-hidden="true" />}
        {confirm && <LinkConfirm url={confirm} onClose={() => setConfirm(null)} />}
      </div>
    </ConfirmCtx.Provider>
  );
});
