// Files the user drops on or pastes into a page, held by the page only as `scope_file` handles like a picked file.
// Only the preload calls these, over their own IPC channels: a dropped file's
// path comes from `webUtils.getPathForFile`, which gives none for a File the page made itself.
import type { Surface } from '../../common/bridge.ts';
import type { PageSession } from '../../common/page.ts';
import { ORIGIN } from '../../common/ui.ts';
import { IMAGE_FILE_TYPES, MAX_IMAGE_BYTES, MAX_SCOPE_FILES } from '../../../../../protocol/ui-bridge/shell.mts';
import { imageExtensions, MAX_DOCUMENT_BYTES, pastedImages } from '../../common/adoption.ts';
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

const IMAGE_SCOPE_TYPES = new Set(IMAGE_FILE_TYPES);

export const SCOPE_FILE_TYPES = [
  'md', 'txt', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf',
  'xml', 'html', 'htm', 'css', 'scss', 'py', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
  'swift', 'm', 'mm', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'rs', 'go', 'java', 'kt',
  'rb', 'php', 'lua', 'ps1', 'sql', 'r', 'sh', 'zsh', 'bash', 'tex', 'rst', 'log',
  'diff', 'patch', 'pdf', 'docx', 'xlsx', 'pptx', 'png', 'jpg', 'jpeg', 'gif', 'webp',
];
let pasteGeneration = 0;

export function clearPasted(supportDir: string): void {
  pasteGeneration++;
  rmSync(join(supportDir, 'pasted'), { recursive: true, force: true });
}

/** Twice agentd's expiry of a file scope (`create_scope`'s default `ttl`, 24 h, in
 *  agent/agentd/character_agent/services/workspace.py): a pasted image is read by its path until its scope expires, and the
 *  scope starts when the message is sent, when agentd.request sets the file's mtime anew. */
export const PASTED_KEEP_MS = 48 * 3600 * 1000;
/** The names `adoptPasted` writes. */
const PASTED_NAME = new RegExp(`^pasted-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(${[...imageExtensions.values()].join('|')})$`);
/** The pages that pasted: a draft holds its pasted files by the handles in its page's `picked`. */
const pastingPages = new Set<PageSession>();

/** Deletes the pasted images in `<supportDir>/pasted` written more than PASTED_KEEP_MS before `now`, but none a page still
 *  holds a handle of; nothing else there. */
export function dropOldPasted(supportDir: string, now = Date.now()): void {
  const dir = join(supportDir, 'pasted');
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const held = new Set([...pastingPages].flatMap((page) => [...page.picked.values()].map((entry) => entry.path)));
  for (const name of names) {
    if (!PASTED_NAME.test(name)) continue;
    const path = join(dir, name);
    if (held.has(path)) continue;
    try {
      const s = lstatSync(path);
      if (s.isFile() && now - s.mtimeMs > PASTED_KEEP_MS) rmSync(path, { force: true });
    } catch {
      // Gone meanwhile, or open in agentd on Windows: the next run takes it.
    }
  }
}

export interface Adopted { handle: string; displayName: string; size: number }
type Picked = PageSession['picked'];

function hold(picked: Picked, path: string, displayName: string, size: number, discard?: () => void): Adopted {
  const handle = randomUUID().toUpperCase();
  picked.set(handle, { purpose: 'scope_file', path, ...(discard && { discard }) });
  return { handle, displayName, size };
}

/** One handle per path that is a regular file of a scope type; the others are left out. */
export async function adoptPaths(paths: unknown, picked: Picked): Promise<Adopted[]> {
  if (!Array.isArray(paths)) return [];
  const out: Adopted[] = [];
  for (const p of paths.slice(0, MAX_SCOPE_FILES)) {
    if (typeof p !== 'string' || p === '') continue;
    const ext = extname(p).slice(1).toLowerCase();
    if (!SCOPE_FILE_TYPES.includes(ext)) continue;
    const s = await stat(p).catch(() => null);
    const maxBytes = IMAGE_SCOPE_TYPES.has(ext) ? MAX_IMAGE_BYTES : MAX_DOCUMENT_BYTES;
    if (s?.isFile() && s.size <= maxBytes) out.push(hold(picked, p, basename(p), s.size));
  }
  return out;
}

/** An unused handle owns its copy until release or the end of its document. */
export async function adoptPasted(items: unknown, page: PageSession, dir: string): Promise<Adopted[]> {
  const images = pastedImages(items);
  if (!images.length) return [];
  const generation = page.generation, batch = pasteGeneration;
  const files: { path: string; name: string; size: number }[] = [];
  let committed = false;
  pastingPages.add(page);
  await mkdir(dir, { recursive: true });
  try {
    for (const { type, data } of images) {
      const name = `pasted-${randomUUID()}.${imageExtensions.get(type)!}`;
      const path = join(dir, name);
      files.push({ path, name, size: data.byteLength });
      await writeFile(path, new Uint8Array(data), { mode: 0o600 });
      if (generation !== page.generation || batch !== pasteGeneration) return [];
    }
    const handles = files.map(({ path, name, size }) =>
      hold(page.picked, path, name, size, () => rmSync(path, { force: true })));
    committed = true;
    return handles;
  } finally {
    if (!committed) for (const { path } of files) rmSync(path, { force: true });
  }
}

export function filePage(event: { sender: { mainFrame: object }; senderFrame: { origin: string } | null },
  entry?: { surface: Surface; page: PageSession }): PageSession | undefined {
  return entry?.surface === 'main' && event.senderFrame?.origin === ORIGIN && event.senderFrame === event.sender.mainFrame ? entry.page : undefined;
}
