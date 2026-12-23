// Fails on a page of docs/ that the site or the app's help panel cannot show.
import { pageFiles, readDoc, readNotices, siteMarkdown } from '../src/docs.mjs';

readNotices();
for (const rel of pageFiles()) {
  const { head, body } = readDoc(rel);
  siteMarkdown(rel, body);
  if (!/^manual\/.+\//.test(rel)) continue;
  for (const key of ['id', 'group', 'title', 'order']) if (!head[key]) throw new Error(`docs/${rel}: needs ${key}`);
}
