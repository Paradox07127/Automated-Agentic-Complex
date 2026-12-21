import { DOCS, BASE, GITHUB, pageFiles, pageId, readDoc, siteMarkdown } from './docs.mjs';

/** Sends the addresses of the single-page site (`?tab=manual&entry=voice`, `guide=`, `lang=en`) to today's pages. */
function oldLinks() {
  const pages = pageFiles()
    .map(pageId)
    .filter((id) => /^(manual\/.+|guides)\//.test(id))
    .map((id) => [id.split('/').at(-1), `${id}/`]);
  return `(() => {
  const query = new URLSearchParams(location.search);
  const page = new Map(${JSON.stringify(pages)}).get(query.get('entry') ?? query.get('guide')) ?? '';
  const lang = query.get('lang') === 'en' ? 'en/' : '';
  if (page || lang) location.replace('${BASE}/' + lang + page);
})();`;
}

async function readPage(rel, { parseData, renderMarkdown, generateDigest, config }) {
  const id = pageId(rel);
  const { head, body } = readDoc(rel);
  const h1 = head.title ? null : /^# (.+)\n/.exec(body);
  if (!head.title && !h1) throw new Error(`docs/${rel}: no title in the front matter and no "# " heading at the top`);
  const { markdown, anchors } = siteMarkdown(rel, h1 ? body.slice(h1[0].length) : body);
  // The place of the page in Starlight's own content directory, from which Starlight takes the sidebar folder and the language.
  const filePath = `src/content/docs/${id}.md`;
  const data = await parseData({
    id,
    filePath,
    data: {
      title: head.title ?? h1[1],
      editUrl: `${GITHUB}/edit/main/docs/${rel}`,
      sidebar: { order: Number(head.order ?? 99) },
      ...(id === 'index' ? { head: [{ tag: 'script', content: oldLinks() }] } : {}),
    },
  });
  const rendered = await renderMarkdown(markdown, { fileURL: new URL(filePath, config.root) });
  return { rel, anchors, entry: { id, data, filePath, body: markdown, digest: generateDigest({ data, markdown }), rendered } };
}

function checkAnchors(pages) {
  const slugs = new Map(pages.map(({ entry }) => [entry.id, entry.rendered.metadata.headings.map((heading) => heading.slug)]));
  const broken = pages.flatMap(({ rel, anchors }) =>
    anchors.filter(({ id, hash }) => !(slugs.get(id) ?? slugs.get(id.replace(/^en\//, ''))).includes(hash)).map(({ id, hash }) => `docs/${rel}: ${id}#${hash}`),
  );
  if (broken.length) throw new Error(`links to missing headings:\n${broken.join('\n')}`);
}

/** Content loader for the Markdown in ../docs. */
export const acDocs = () => ({
  name: 'ac-docs',
  load: async (context) => {
    const { store, watcher, logger } = context;
    const sync = async () => {
      const pages = await Promise.all(pageFiles().map((rel) => readPage(rel, context)));
      checkAnchors(pages);
      store.clear();
      for (const { entry } of pages) store.set(entry);
    };
    await sync();
    watcher?.add(DOCS);
    watcher?.on('all', (_event, path) => {
      if (path.startsWith(DOCS) && path.endsWith('.md')) sync().catch((error) => logger.error(error.message));
    });
  },
});
