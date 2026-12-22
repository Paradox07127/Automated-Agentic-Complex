import i18next from '../../i18n';
import { labelTable } from '../labelTable';

/** danger.py rule codes in words. */
const DANGER_RULE: Readonly<Record<string, string>> = labelTable(
  ['sudo', 'pipe_to_shell', 'rm_recursive', 'recursive_permissions', 'disk', 'find_delete', 'git_force_push', 'git_discard', 'sensitive_path', 'unparsable'] as const,
  (id) => i18next.t(`features:approval.dangerRule.${id}`),
);

/** The rule an approval hit, in words; an unknown code reads as the generic sentence. */
export function dangerRuleText(rule: string): string {
  return DANGER_RULE[rule] ?? i18next.t('features:approval.dangerRuleGeneric');
}
