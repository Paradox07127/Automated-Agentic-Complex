import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { NavTarget } from '../../shell/nav';
import { toast } from '../../shell/toast';
import { Kbd } from '../../ui';
import { BlockView, type MarkdownLook, words } from '../markdown/Markdown';
import { type Block, parseBlocks } from '../markdown/parse';
import { imageUrl } from './images';
import { appTarget, imageWebUrl, leads, webUrlOf } from './links';
import styles from './MarkdownView.module.css';

/** What a text's links and `{key:…}` names do where it is shown. */
export interface MarkdownPlace {
  /** Whether a `[text](x.md)` link names an entry this place can open. */
  isEntry: (id: string) => boolean;
  onEntry: (id: string) => void;
  onApp: (target: NavTarget) => void;
  onWeb: (url: string) => void;
  /** The user's key for a setting id. */
  keyLabel: (id: string) => string;
}

function link(label: ReactNode, href: string, place: MarkdownPlace): ReactNode {
  if (href.startsWith('app:')) {
    const target = appTarget(href);
    if (!leads(target)) return label;
    return (
      <button type="button" className={styles.jump} data-app-link={href} onClick={() => place.onApp(target)}>
        {label}
      </button>
    );
  }
  const file = /(?:^|\/)([\w-]+)(?:\.en)?\.md(?:#.*)?$/.exec(href)?.[1];
  if (file && place.isEntry(file)) {
    return (
      <button type="button" className={styles.jump} onClick={() => place.onEntry(file)}>
        {label}
      </button>
    );
  }
  const url = webUrlOf(href);
  return url ? webLink(label, url, place) : label;
}

function webLink(label: ReactNode, url: string, place: MarkdownPlace): ReactNode {
  return (
    <a
      className={styles.jump}
      href={url}
      onClick={(e) => {
        e.preventDefault();
        place.onWeb(url);
      }}
    >
      {label}
    </a>
  );
}

/** A picture; the website's text can name one that is newer than this build, which is then a link to it. */
function image(alt: string, name: string, place: MarkdownPlace): ReactNode {
  const src = imageUrl(name);
  return src ? <img className={styles.image} src={src} alt={alt} /> : webLink(`${alt} ↗`, imageWebUrl(name), place);
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const { t } = useTranslation(['common', 'features']);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copy = () =>
    void navigator.clipboard.writeText(code).then(
      () => setCopied(true),
      () => toast(t('features:help.codeCopyFailed'), { severity: 'danger' }),
    );
  return (
    <div className={styles.block}>
      <div className={styles.blockHead}>
        <span>{lang}</span>
        <button type="button" onClick={copy}>
          {copied ? t('features:help.codeCopied') : t('actions.copy')}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

const HEADINGS = ['h3', 'h4', 'h5'] as const;

const lookOf = (place: MarkdownPlace): MarkdownLook => {
  const look: MarkdownLook = {
    codeClass: styles.code!,
    tableClass: styles.table!,
    // An address in a link's own text is only its words.
    link: (of, href) => link(words(of, { ...look, url: (url) => url }), href, place),
    image: (src, alt) => {
      const name = /^(?:\.\.\/)+images\/([\w.-]+)$/.exec(src)?.[1];
      return name ? image(alt, name, place) : alt;
    },
    url: (url) => webLink(url, url, place),
    keyCap: (id) => <Kbd>{place.keyLabel(id)}</Kbd>,
    code: (code, lang) => <CodeBlock lang={lang} code={code} />,
    joinsLines: true,
    text: (text) => <p>{words(text, look)}</p>,
    heading: (level, text) => {
      const Heading = HEADINGS[level];
      return <Heading>{words(text, look)}</Heading>;
    },
    quote: (tone, lines) => (
      <aside className={styles.callout} data-tone={tone ?? 'note'}>
        {lines.filter((l) => l.trim()).map((l, i) => <p key={i}>{words(l, look)}</p>)}
      </aside>
    ),
  };
  return look;
};

/** Blocks `from` on, each heading with what stands under it as a section, until a heading of `above` or a higher level. */
function sections(blocks: readonly Block[], look: MarkdownLook, from = 0, above = -1): { views: ReactNode[]; next: number } {
  const views: ReactNode[] = [];
  let i = from;
  while (i < blocks.length) {
    const b = blocks[i]!;
    const view = <BlockView key={i} block={b} look={look} />;
    if (b.kind !== 'h') {
      views.push(view);
      i += 1;
      continue;
    }
    if (b.level <= above) break;
    const under = sections(blocks, look, i + 1, b.level);
    views.push(
      <section key={i} className={styles.section}>
        {view}
        {under.views}
      </section>,
    );
    i = under.next;
  }
  return { views, next: i };
}

/** A docs text, drawn from the shared parser (../markdown/parse.ts); its links and names do what `place` says. */
export function MarkdownView({ text, place }: { text: string; place: MarkdownPlace }) {
  return (
    <div className={styles.body} data-selectable="">
      {sections(parseBlocks(text), lookOf(place)).views}
    </div>
  );
}
