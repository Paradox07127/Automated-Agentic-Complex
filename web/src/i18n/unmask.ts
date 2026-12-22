// Redaction markers (`[已遮蔽:<类>]`, agentd's brain/egress.py and look.py, the shell's attention redactText) are Chinese in agentd's
// text; what shows that text reads each in the display language. appCommon `mask` holds every marker as its zh-Hans value.
import zhAppCommon from '../../../protocol/i18n/zh-Hans/appCommon.json';
import i18next, { tKey } from '../i18n';

const KEY = new Map(Object.entries(zhAppCommon.mask).map(([key, marker]) => [marker, key]));
const MARKER = new RegExp([...KEY.keys()].map((marker) => marker.replace(/[[\]]/g, '\\$&')).join('|'), 'g');

/** `text` with each redaction marker in the display language; zh-Hans shows it as it is. */
export function unmasked(text: string): string {
  if (i18next.language === 'zh-Hans' || !text.includes('[')) return text;
  return text.replace(MARKER, (marker) => tKey(`appCommon:mask.${KEY.get(marker)!}`));
}
