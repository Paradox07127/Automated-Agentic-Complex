// Serves docs/images, which the pages and the app's pictures name.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The build moves this module, so its own address does not lead to docs/; npm runs astro in docs-site/.
const DIR = join(process.cwd(), '../docs/images');

export const getStaticPaths = () => readdirSync(DIR).filter((name) => !name.startsWith('.')).map((name) => ({ params: { name } }));
export const GET = ({ params }) => new Response(readFileSync(join(DIR, params.name)));
