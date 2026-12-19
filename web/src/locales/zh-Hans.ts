// One display language's tables in one chunk; src/i18n.ts loads it when the page shows that language.
export default import.meta.glob<Record<string, unknown>>('../../../protocol/i18n/zh-Hans/*.json', { eager: true, import: 'default' });
