import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { post } from '../../bridge/agentd';
import { REPLAY_GUIDE, startTour } from '../../guide/GuideLayer';
import { pageTour } from '../../guide/tours';
import { ONBOARDING_ROW } from '../../shell/CmdPalette.data';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { toast } from '../../shell/toast';
import { Btn, Empty, SearchField } from '../../ui';
import { CODEX_GROUPS, groupLabel, searchCodex, type MergedCodex } from '../codex/data';
import { entryUrl } from '../codex/links';
import { MarkdownView } from '../codex/MarkdownView';
import type { CodexEntry } from '../codex/types';
import styles from './HelpPanel.module.css';
import { EntryStrips, FootKey, GroupRow, Paper, type HelpActions } from './parts';
import { HotkeyTables, PermissionTable } from './tables';

/** 排障's group, shown on its own tab. */
export const TROUBLE = 'trouble';

/** The article whose foot holds the first setup and the page tour. */
const FIRST_STEPS = 'first-steps';

interface ManualListProps {
  codex: MergedCodex;
  current: string | undefined;
  /** The open group; null while all are shut. */
  group: string | null | undefined;
  query: string;
  onQuery: (q: string) => void;
  onGroup: (id: string | null) => void;
  onPick: (id: string) => void;
}

export function ManualList({ codex, current, group, query, onQuery, onGroup, onPick }: ManualListProps) {
  const { t } = useTranslation('features');
  const found = query.trim() ? searchCodex(query, codex).entries : null;
  return (
    <>
      <div className={styles.search}>
        <SearchField look="capsule" value={query} label={t('help.search')} placeholder={t('help.search')} onChange={onQuery} />
      </div>
      {found && (found.length ? <EntryStrips entries={found} current={current} onPick={onPick} /> : <Empty inline title={t('help.searchEmpty')} />)}
      {!found &&
        CODEX_GROUPS.filter((g) => g.id !== TROUBLE).map((g) => {
          const entries = codex.entries.filter((e) => e.group === g.id);
          return (
            <div key={g.id} className={styles.section}>
              <GroupRow
                label={groupLabel(g)}
                count={entries.length}
                open={g.id === group}
                onToggle={() => onGroup(g.id === group ? null : g.id)}
              />
              {g.id === group && <EntryStrips entries={entries} current={current} onPick={onPick} />}
            </div>
          );
        })}
    </>
  );
}

/** Tables the app draws under an article from the user's own state; the website has fixed ones in their place. */
const LIVE: Readonly<Record<string, (actions: HelpActions) => ReactNode>> = {
  hotkeys: (a) => <HotkeyTables keyLabel={a.keyLabel} />,
  permissions: (a) => <PermissionTable onEntry={a.onEntry} />,
};

/** A manual entry; `page` is the page behind the window. */
export function EntryPaper({ entry, page, actions }: { entry: CodexEntry; page: string | undefined; actions: HelpActions }) {
  const { t } = useTranslation(['features', 'settings']);
  const plugins = usePlugins();
  const { leave } = actions;
  const on = entry.plugin && plugins[entry.plugin];

  const setUp = () =>
    leave(() => {
      if (!plugins.light_ai && !plugins.harness_bridge) {
        navigate({ page: 'settings', group: 'kernel', item: 'svc' });
        toast(t('help.noEngine'));
        return;
      }
      navigate({ page: 'chat' });
      void post('/say', { text: t('help.setUpMessage', { title: entry.title }) }).catch(() => toast(t('help.sendFailed'), { severity: 'danger' }));
    });

  const first = entry.id === FIRST_STEPS;
  return (
    <Paper
      title={entry.title}
      state={
        entry.plugin && (
          <span className={styles.state} data-on={on || undefined}>
            {t(on ? 'help.on' : 'help.off')}
          </span>
        )
      }
      foot={
        <>
          <FootKey onClick={setUp}>{t('help.setUp')}</FootKey>
          {entry.tour && <FootKey onClick={() => leave(() => startTour(entry.tour!))}>{t('help.teach')}</FootKey>}
          {first && pageTour(page) && <FootKey onClick={() => leave(() => void window.dispatchEvent(new Event(REPLAY_GUIDE)))}>{t('help.replay')}</FootKey>}
          {first && (
            <FootKey main onClick={() => leave(() => navigate(ONBOARDING_ROW))}>
              {t('settings:rows.onb')}
            </FootKey>
          )}
          {entry.target && (
            <FootKey main onClick={() => leave(() => navigate(entry.target!))}>
              {t('help.go')}
            </FootKey>
          )}
        </>
      }
    >
      <MarkdownView text={entry.body} place={actions} />
      {LIVE[entry.id]?.(actions)}
      {entry.more && !LIVE[entry.id] && (
        <p className={styles.more}>
          <Btn variant="link" onClick={() => actions.onWeb(entryUrl(entry))}>
            {`${t('help.moreOnWeb')} ↗`}
          </Btn>
        </p>
      )}
    </Paper>
  );
}
