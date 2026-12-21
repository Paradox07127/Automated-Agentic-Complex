import { defineCollection } from 'astro:content';
import { docsSchema } from '@astrojs/starlight/schema';
import { acDocs } from './docs-loader.mjs';

export const collections = { docs: defineCollection({ loader: acDocs(), schema: docsSchema() }) };
