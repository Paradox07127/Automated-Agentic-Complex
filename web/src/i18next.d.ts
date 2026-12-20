// i18next's key and placeholder types: protocol/i18n/resources.d.ts (web/scripts/i18n.mjs --write).
import type { Resources } from '../../protocol/i18n/resources';

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'common';
    resources: Resources;
    /** zh-Hans `{{ta}}`: the current character's pronoun (i18n.ts). */
    defaultVariables: { ta: string };
  }
}
