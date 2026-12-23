// Writes manifest.json and codex-bundle.json (the app's notices) into the built site.
// Usage: node scripts/emit-bundle.mjs [output directory]
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readNotices } from '../src/docs.mjs';

const OUT = resolve(process.argv[2] ?? fileURLToPath(new URL('../../web/dist-docs', import.meta.url)));

const notices = readNotices();

const hash = createHash('sha256').update(JSON.stringify(notices)).digest('hex').slice(0, 10);
const updatedAt = new Date().toISOString();
const version = `${updatedAt.slice(0, 10).replace(/-/g, '')}.${hash.slice(0, 6)}`;

const bundleJson = JSON.stringify({ version, updated_at: updatedAt, notices });
const manifest = {
  version,
  updated_at: updatedAt,
  bundle_url: './codex-bundle.json',
  bundle_bytes: Buffer.byteLength(bundleJson, 'utf8'),
  notices: notices.map(({ id, tag, date, title, summary }) => ({ id, tag, date, title, summary })),
};

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, 'codex-bundle.json'), bundleJson, 'utf8');
writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
writeFileSync(join(OUT, '.nojekyll'), '', 'utf8');

console.log(`DOCS-BUNDLE ok version=${version} notices=${notices.length} bundle=${(Buffer.byteLength(bundleJson, 'utf8') / 1024).toFixed(1)}KB`);
