// The pictures of docs/images, by file name, as files of this build.
const FILES = import.meta.glob<string>('../../../../docs/images/*.{png,jpg,webp,svg}', { query: '?url', import: 'default', eager: true });
const URLS = new Map(Object.entries(FILES).map(([path, url]) => [path.slice(path.lastIndexOf('/') + 1), url]));

export const imageUrl = (name: string): string | undefined => URLS.get(name);
