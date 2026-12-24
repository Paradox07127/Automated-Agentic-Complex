// Redaction markers (`[已遮蔽:<类>]`, agentd's brain/egress.py) are Chinese in agentd's
// text; what shows that text reads each in the display language. appCommon `mask` holds every marker as its zh-Hans value;
// a card numbers those of several values, as in `[已遮蔽:邮箱 1]`.
import zhAppCommon from '../../../protocol/i18n/zh-Hans/appCommon.json';
import i18next, { tKey } from '../i18n';

const KEY = new Map(Object.entries(zhAppCommon.mask).map(([key, marker]) => [marker, key]));
const MARKER = new RegExp(`(${[...KEY.keys()].map((marker) => marker.slice(0, -1).replace('[', '\\[')).join('|')})( \\d+)?\\]`, 'g');

/** `text` with each redaction marker in the display language; zh-Hans shows it as it is. */
export function unmasked(text: string): string {
  if (i18next.language === 'zh-Hans' || !text.includes('[')) return text;
  return text.replace(MARKER, (_, marker: string, number = '') => tKey(`appCommon:mask.${KEY.get(`${marker}]`)!}`).replace(/]$/, `${number}]`));
}
