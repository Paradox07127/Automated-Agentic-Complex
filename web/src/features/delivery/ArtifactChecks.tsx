import { useTranslation } from 'react-i18next';
import type { Artifact } from '../../domain';
import i18next from '../../i18n';
import { labelTable } from '../labelTable';

const CHECK: Record<string, string> = labelTable(
  [
    'artifact_current', 'nonempty', 'input_current', 'artifact_input_current', 'source_authorized', 'source_provenance', 'source_reference',
    'required_section', 'json_parse', 'csv_required', 'csv_shape', 'required_column', 'row_count', 'numeric_column', 'calculation',
    'scope_revoked', 'scope_expired', 'scope_changed',
  ] as const,
  (id) => i18next.t(`features:delivery.check.${id}`),
);

/** The checks an artifact failed, each with the column or section it failed on. */
export function failedChecks(a: Artifact): string {
  const problem = (check: string, field: string | undefined) => {
    const words = CHECK[check] ?? i18next.t('features:delivery.checkFailed');
    return field ? i18next.t('features:delivery.checkWithField', { check: words, field }) : words;
  };
  return a.validation?.checks.filter((c) => !c.ok).map((c) => problem(c.check, c.column || c.section || undefined)).join(i18next.t('features:shared.clauseSep')) ?? '';
}

/** Keep attempted self-checks distinct from passing checks, including on a failed delivery. */
export function ArtifactChecks({ artifacts }: { artifacts: readonly Artifact[] }) {
  const { t } = useTranslation('features');
  const failed = artifacts.filter((a) => a.validation?.ok === false);
  if (failed.length === 0) return null;
  return <div role="status" aria-label={t('delivery.checksFailedLabel')}>
    <p>{t('delivery.checksFailed')}</p>
    <ul>{failed.map((a) => <li key={a.artifact_id}>{t('delivery.checkLine', { name: a.name, problems: failedChecks(a) })}</li>)}</ul>
  </div>;
}
