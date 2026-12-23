import { useTranslation } from 'react-i18next';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import type { ErrorRecordRow } from '../../bridge/logs';
import { failureEntry, failureWords } from '../../domain/errorText';
import { intlLocale } from '../../i18n';
import { openChatDraft } from '../../shell/chatInput';
import { usePlugins } from '../../shell/plugins';
import { chatRuns } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { Empty, Fold } from '../../ui';
import type { CodexEntry } from '../codex/types';
import { FixActions, OPS } from '../fix';
import styles from './HelpPanel.module.css';
import { EntryStrips, FootKey, GroupRow, Paper, Strip, type HelpActions } from './parts';

const RECENT = 5;
const DAY_MS = 86_400_000;

/** A request agentd refused (`<method> <path> 4xx`) for a reason the table has no words for: the page that sent it showed it. */
const refused = (r: ErrorRecordRow): boolean => / 4\d\d$/.test(r.message) && failureEntry(r.code) === null;

/** The newest record of each code in the last day, newest first, at most 5. */
export function recentErrors(records: readonly ErrorRecordRow[]): ErrorRecordRow[] {
  const recent = records.filter((r) => Date.now() - r.at < DAY_MS && !refused(r)).sort((a, b) => a.at - b.at);
  const newest = [...new Map(recent.map((r) => [r.code, r])).values()];
  return newest.sort((a, b) => b.at - a.at).slice(0, RECENT);
}

/** An error's id among the tab's rows; the other rows are manual entries. */
export const errorId = (r: ErrorRecordRow): string => `error:${r.code}`;

const detailOf = (r: ErrorRecordRow): string => [r.message, r.detail].filter(Boolean).join('\n');

export type TroubleGroup = 'recent' | 'common';

interface TroubleListProps {
  errors: readonly ErrorRecordRow[];
  /** Why there are none; left out while they are being read. */
  none: 'noErrors' | 'errorsUnread' | undefined;
  common: readonly CodexEntry[];
  current: string | undefined;
  group: TroubleGroup | null;
  onGroup: (g: TroubleGroup | null) => void;
  onPick: (id: string) => void;
}

export function TroubleList({ errors, none, common, current, group, onGroup, onPick }: TroubleListProps) {
  const { t } = useTranslation(['features', 'domain']);
  const day = (at: number) =>
    new Date(at).toDateString() === new Date().toDateString()
      ? t('domain:conversation.group.today')
      : new Intl.DateTimeFormat(intlLocale(), { month: 'numeric', day: 'numeric' }).format(at);
  const toggle = (g: TroubleGroup) => onGroup(g === group ? null : g);
  return (
    <>
      <div className={styles.section}>
        <GroupRow label={t('help.recent')} count={errors.length} open={group === 'recent'} onToggle={() => toggle('recent')} />
        {group === 'recent' &&
          errors.map((r, i) => (
            <Strip
              key={r.code}
              index={i}
              on={errorId(r) === current}
              clock
              top={formatClock(r.at)}
              bottom={day(r.at)}
              title={failureWords({ code: r.code, detail: detailOf(r) }).reason}
              onPick={() => onPick(errorId(r))}
            />
          ))}
        {none && <Empty inline title={t(`help.${none}`)} />}
      </div>
      <div className={styles.section}>
        <GroupRow label={t('help.common')} count={common.length} open={group === 'common'} onToggle={() => toggle('common')} />
        {group === 'common' && <EntryStrips entries={common} current={current} onPick={onPick} />}
      </div>
    </>
  );
}

export function ErrorPaper({ record, actions }: { record: ErrorRecordRow; actions: HelpActions }) {
  const { t } = useTranslation(['features', 'common']);
  const { code } = record;
  const detail = detailOf(record);
  const w = failureWords({ code, detail });
  const raw = [w.code, detail].filter(Boolean).join('\n');
  const onNav = () => actions.leave(() => {});
  const canAsk = chatRuns(usePlugins());
  const copy = () => void OPS['app.action copy_diagnostics']!().then(({ message, ...opts }) => toast(message, opts));
  return (
    <Paper title={w.reason} foot={
        <>
          <FootKey onClick={copy}>{t('fix.actions.copy_diagnostics')}</FootKey>
          {canAsk && (
            <FootKey main onClick={() => actions.leave(() => openChatDraft(t('fix.askDraft', { reason: w.reason, code })))}>
              {t('fix.ask')}
            </FootKey>
          )}
        </>
      }>
      <div className={styles.fix} data-code={code}>
        {w.next && <p>{w.next}</p>}
        <FixActions code={code} omit={['copy_diagnostics']} onNav={onNav} />
        {raw && (
          <Fold label={t('common:actions.details')}>
            <pre data-selectable="">{raw}</pre>
          </Fold>
        )}
      </div>
    </Paper>
  );
}
