import { Trans, useTranslation } from 'react-i18next';
import { Icon, PageEmpty } from '../../ui';
import { groupLabel, type RegEntry } from './registry';
import { SetSection } from './SetSection';
import styles from './SearchResults.module.css';

interface SearchResultsProps {
  q: string;
  results: RegEntry[];
  onPick: (r: RegEntry) => void;
}

function Hit({ text, q }: { text: string; q: string }) {
  const n = q.trim();
  const i = text.toLowerCase().indexOf(n.toLowerCase());
  if (i < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + n.length)}</mark>
      {text.slice(i + n.length)}
    </>
  );
}

function Result({ r, q, onPick }: { r: RegEntry; q: string; onPick: (r: RegEntry) => void }) {
  const { t } = useTranslation('settings');
  const away = r.group.startsWith('@');
  // The plug-in rows are on 功能, a page of its own.
  const crumb = away ? r.section : r.group === 'features' ? t('search.crumbFeatures', { section: r.section }) : t('search.crumb', { group: groupLabel(r.group), section: r.section });
  return (
    <li>
      <button type="button" className={styles.row} onClick={() => onPick(r)}>
        <span className={styles.main}>
          <span className={styles.title}>
            <span>
              <Hit text={r.label} q={q} />
            </span>
            {r.deletesData && <span className={styles.danger}>{t('search.deletes')}</span>}
          </span>
          <span className={styles.crumb}>{crumb}</span>
        </span>
        <span className={styles.go} aria-hidden="true">
          {away ? '↗' : '›'}
        </span>
      </button>
    </li>
  );
}

/** Settings search: the rows here (label with the hit, 「设置 › 组 › 分区」 or 「功能 › 分区」), then the ones on other pages; a click or Enter deep-links to the first. */
export function SearchResults({ q, results, onPick }: SearchResultsProps) {
  const { t } = useTranslation('settings');
  if (results.length === 0) {
    return (
      <div className={styles.none}>
        <PageEmpty mark={<Icon name="search" />} title={t('search.empty', { q: q.trim() })} desc={t('search.emptyDesc')} />
      </div>
    );
  }
  const here = results.filter((r) => !r.group.startsWith('@'));
  const away = results.filter((r) => r.group.startsWith('@'));
  return (
    <div className={styles.res}>
      <p className={styles.count}>
        <Trans t={t} i18nKey="search.found" count={results.length} components={{ num: <span className="num" /> }} />
      </p>
      {here.length > 0 && (
        <ul className={styles.list} aria-label={t('search.results', { count: results.length })}>
          {here.map((r) => (
            <Result key={r.id} r={r} q={q} onPick={onPick} />
          ))}
        </ul>
      )}
      {away.length > 0 && (
        <SetSection title={t('search.elsewhere')}>
          <ul className={styles.list} aria-label={t('search.elsewhere')}>
            {away.map((r) => (
              <Result key={r.id} r={r} q={q} onPick={onPick} />
            ))}
          </ul>
        </SetSection>
      )}
    </div>
  );
}
