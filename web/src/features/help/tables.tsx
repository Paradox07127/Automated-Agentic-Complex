// The live tables under two articles of 新手上路: the user's own keys, and what each plug-in needs and whether it is on.
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { shellPlatform } from '../../bridge/platformText';
import i18next from '../../i18n';
import { costText } from '../../pages/features/entries';
import { labelOf } from '../../pages/settings/registry';
import { pluginKey, usePlugins } from '../../shell/plugins';
import { Kbd } from '../../ui';
import { SHOWCASE_ITEMS } from '../codex/data';
import md from '../codex/MarkdownView.module.css';

/** The permissions the Windows helper reads; the others it reports as not applicable. */
const WINDOWS_PERMS: ReadonlySet<string> = new Set(['microphone', 'notifications']);

const GLOBAL_KEYS =['hk_ptt', 'hk_talk', 'hk_quick', 'hk_look', 'hk_sel', 'hk_wheel', 'hk_hide', 'hk_pass'];

const WINDOW_KEYS = [
  ['hk_cmdk', 'common:nav.quickSearch'],
  ['hk_new', 'common:actions.assignTask'],
  ['hk_page_home', 'common:nav.home'],
  ['hk_page_overview', 'common:nav.dailyReport'],
  ['hk_page_chat', 'common:nav.chat'],
  ['hk_page_memory', 'common:nav.memory'],
  ['hk_page_character', 'common:nav.operator'],
  ['hk_page_tasks', 'common:nav.tasks'],
  ['hk_page_features', 'common:nav.features'],
  ['hk_page_settings', 'common:nav.settings'],
] as const;

function Table({ label, head, rows }: { label: string; head: string[]; rows: Array<{ id: string; cells: ReactNode[] }> }) {
  return (
    <div className={md.table}>
      <table aria-label={label}>
        <thead>
          <tr>{head.map((h) => <th key={h}>{h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>{r.cells.map((c, i) => <td key={i}>{c}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function HotkeyTables({ keyLabel }: { keyLabel: (id: string) => string }) {
  const { t } = useTranslation('features');
  const key = (text: string) => <Kbd>{text}</Kbd>;
  const head = [t('help.keys.action'), t('help.keys.key')];
  return (
    <div className={md.body}>
      <h3>{t('help.keys.global')}</h3>
      <Table label={t('help.keys.global')} head={head} rows={GLOBAL_KEYS.map((id) => ({ id, cells: [labelOf(id), key(keyLabel(id))] }))} />
      <h3>{t('help.keys.window')}</h3>
      <Table
        label={t('help.keys.window')}
        head={head}
        rows={[
          ...WINDOW_KEYS.map(([id, name]) => ({ id, cells: [i18next.t(name), key(keyLabel(id))] })),
          { id: 'tabs', cells: [t('help.keys.tabs'), <>{key('Q')} {key('E')}</>] },
          { id: 'back', cells: [t('help.keys.back'), key('Esc')] },
        ]}
      />
    </div>
  );
}

export function PermissionTable({ onEntry }: { onEntry: (id: string) => void }) {
  const { t } = useTranslation(['features', 'settings', 'common']);
  const plugins = usePlugins();
  const docs = new Map(SHOWCASE_ITEMS.map((s) => [s.id, s.docId]));
  const asked = (kinds: readonly string[]) => (shellPlatform() === 'windows' ? kinds.filter((k) => WINDOWS_PERMS.has(k)) : kinds);
  return (
    <div className={md.body}>
      <Table
        label={t('help.perms.needs')}
        head={[t('help.perms.feature'), t('help.perms.now'), t('help.perms.needs'), t('help.perms.cost')]}
        rows={PLUGINS.map((p) => ({
          id: p.id,
          cells: [
            <button type="button" className={md.jump} onClick={() => onEntry(docs.get(p.id)!)}>
              {labelOf(pluginKey(p.id))}
            </button>,
            t(plugins[p.id] ? 'help.on' : 'help.off'),
            [...asked(p.permissions).map((k) => labelOf(k)), ...asked(p.asks_permissions).map((k) => t('help.perms.optional', { name: labelOf(k) }))].join(t('settings:listSep')) || t('help.perms.none'),
            p.cost === 'none' ? t('settings:featureBoard.costNone') : costText(p.cost, null),
          ],
        }))}
      />
    </div>
  );
}
