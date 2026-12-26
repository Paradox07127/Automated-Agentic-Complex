import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { type PluginId, PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { getBridge } from '../../bridge';
import { CARD_TABLE } from '../../../../protocol/ui-bridge/components.mts';
import { shellPlatform } from '../../bridge/platformText';
import { useCopy } from '../../features/trace/CodeBlock';
import { navigate } from '../../shell/nav';
import { pluginKey, usePlugins } from '../../shell/plugins';
import { offReason, PLUGIN_OPEN, unmet } from '../../shell/switches';
import { openHelp } from '../../features/help';
import { guideOf, SHOWCASE_ITEMS } from '../../features/codex/showcase';
import { startTour } from '../../guide/GuideLayer';
import { Btn, InfoTip, KV, Pill, SRow, SRowCompactScope, StatusTag } from '../../ui';
import { FeatureIcon } from '../../ui/game';
import { bandTip, sendsOf, Why } from '../settings/Band';
import { useSettings } from '../settings/ctx';
import { ExcludeList } from '../settings/ExcludeList';
import { useFeature } from '../settings/featureState';
import { usePluginFlip, switchingOf } from '../settings/flip';
import { FirstUseLine } from '../settings/firstUse';
import { permMissingText, type PermRow, unconfirmed } from '../settings/perms';
import { type Components, useMissing } from '../settings/groups/Components';
import { ForgetRows } from '../settings/groups/Data';
import { FeatureSettings } from '../settings/groups/FeatureRows';
import type { Services } from '../settings/groups/ServicesData';
import { featureRows, featureRowShown, groupOf, labelOf, OFF_ROWS } from '../settings/registry';
import { costText, entriesOf, iconOf, nameOf, type FeatureEntry } from './entries';
import { TAG_TONE, type FeatureGraph } from './graph';
import styles from './board.module.css';

interface DetailProps {
  id: PluginId;
  graph: FeatureGraph;
  items: readonly FeatureEntry[];
  on: (id: string) => boolean;
  services: Services;
  components: Components;
  onPick: (id: string) => void;
}

/** A plug-in on its own: its alternatives, each as a chip that picks its node, green while on, orange while off. */
function Chips({ ids, on, onPick }: { ids: readonly string[]; on: (id: string) => boolean; onPick: (id: string) => void }) {
  const { t } = useTranslation('settings');
  return ids.map((id, i) => (
    <span key={id} className={styles.alt}>
      <button type="button" className={styles.chip} data-on={on(id) || undefined} onClick={() => onPick(id)}>
        {nameOf(id)}
      </button>
      {i < ids.length - 1 && <em>{t('featureBoard.or')}</em>}
    </span>
  ));
}

/** What starts the `agentic-complex` MCP server 外部智能体接入 puts in the support dir's `bin`, found from the log folder beside it; null until read. */
function useMcpServer(want: boolean): { command: string; args: string[] } | null {
  const [server, setServer] = useState<{ command: string; args: string[] } | null>(null);
  useEffect(() => {
    if (!want) return;
    let live = true;
    getBridge().logs.sources().then(
      ({ dirs }) => {
        const windows = shellPlatform() === 'windows', sep = windows ? '\\' : '/';
        const support = dirs.support.slice(0, dirs.support.lastIndexOf(sep));
        const program = `${support}${sep}bin${sep}agentic-complex`;
        if (live && support) setServer(windows ? { command: 'cmd', args: ['/c', `${program}.cmd`, 'mcp'] } : { command: program, args: ['mcp'] });
      },
      () => {},
    );
    return () => void (live = false);
  }, [want]);
  return want ? server : null;
}

/** The server as the clients' settings files take it: JSON for all but Codex, whose TOML reads a JSON string as its own. */
const configText = {
  json: (s: { command: string; args: string[] }) => JSON.stringify({ mcpServers: { 'agentic-complex': s } }, null, 2),
  codex: (s: { command: string; args: string[] }) => `[mcp_servers.agentic-complex]\ncommand = ${JSON.stringify(s.command)}\nargs = ${JSON.stringify(s.args)}`,
};

function ConfigRow({ kind, text }: { kind: keyof typeof configText; text: string }) {
  const { t } = useTranslation(['settings', 'common', 'features']);
  const { copied, copy } = useCopy(text);
  return (
    <SRow
      id={`external-${kind}`}
      title={t(`featureBoard.mcp.${kind}`)}
      control={
        <Btn size="sm" variant="ghost" icon="copy" onClick={copy}>
          {copied ? t('features:help.codeCopied') : t('common:actions.copy')}
        </Btn>
      }
    >
      <p className={styles.paste}>{t(`featureBoard.mcp.${kind}File`)}</p>
      <code className={styles.path}>{text}</code>
    </SRow>
  );
}

/** A permission a plug-in needs; one not granted leads to its row. */
export function PermNeed({ row }: { row: PermRow }) {
  const { t } = useTranslation('settings');
  const { goRow } = useSettings();
  if (row.state === 'granted') return <span>{t('feature.pill.granted', { perm: row.label })}</span>;
  if (row.state === 'loading' || row.state === 'unread') return <span>{row.label}</span>;
  return (
    <button type="button" className={styles.go} onClick={() => goRow(row.kind)}>
      {permMissingText(row)}
    </button>
  );
}

/** The picked plug-in's details. Its own rows are greyed while it is off; its key turns it on with its missing prerequisites. */
export function FeatureDetail({ id, graph, items, on, services, components, onPick }: DetailProps) {
  const { t } = useTranslation(['settings', 'common', 'features']);
  const { model, perms, native, runtime, goRow } = useSettings();
  const running = usePlugins();
  const flip = usePluginFlip();
  const f = useFeature(id);
  const tableMissing = useMissing(CARD_TABLE);
  const switching = switchingOf(model).find((s) => s.id === id);
  const p = PLUGINS.find((x) => x.id === id)!;
  const state = graph.nodes.find((n) => n.id === id)!.state;
  const isOn = on(id);
  // The program is there only while the feature is on.
  const server = useMcpServer(id === 'external_access' && isOn);
  const reqs = p.requires as readonly string[];
  const lacks = unmet(reqs, on);
  const drives = items.filter((it) => it.requires.some((r) => r.split('|').includes(id))).map((it) => it.id);
  const itemOf = (x: string) => items.find((it) => it.id === x);
  const named = (x: string) => nameOf(x, itemOf(x)?.user);
  // Turned off, these lose their last running prerequisite.
  const stops = isOn ? drives.filter((d) => on(d) && itemOf(d)!.requires.some((r) => r.split('|').includes(id) && !r.split('|').some((x) => x !== id && on(x)))) : [];
  const rows = featureRows(id).filter((r) => groupOf(r) === 'features' && featureRowShown(r, model.vals, services.records.data));
  const entries = entriesOf(itemOf(id)!);
  const to = PLUGIN_OPEN[id];
  const showcase = SHOWCASE_ITEMS.find((s) => s.id === id)!;
  const guide = guideOf(showcase, model.value('voiceProvider'));
  const openOff = !running[id] ? offReason(id) : f.state === 'missing_prerequisite' ? f.why : null;
  const go = to && (
    <Btn size="sm" go disabled={openOff != null} disabledReason={openOff ?? undefined} onClick={() => navigate(to)}>
      {t('common:actions.open')}
    </Btn>
  );

  const rowsOf = (kinds: readonly string[]) =>
    kinds.flatMap((kind) => {
      const row = perms.find((r) => r.kind === kind);
      return row && row.state !== 'unsupported' ? [row] : [];
    });
  const missing = rowsOf(p.permissions as readonly string[]);
  // Asked for by part of the feature only; it runs without them.
  const optional = rowsOf(p.asks_permissions as readonly string[]);
  const lacking = missing.filter((row) => f.missing.includes(row.kind));
  const sends = sendsOf(id, model.value);
  const withIds = lacks.map((r) => r.split('|')[0] as PluginId);
  const blocked = !native;

  // Yellow is for turning on alone; what an on plug-in offers is a white capsule.
  let key;
  if (isOn)
    key = (
      <Btn variant="secondary" size="lg" minWidth={180} tail="close" disabled={blocked} disabledReason={t('bandRow.unread')} onClick={() => flip(id, false)}>
        {t('featureBoard.turnOff')}
      </Btn>
    );
  else
    key = (
      <Btn variant="primary" size="lg" minWidth={180} disabled={blocked} disabledReason={t('bandRow.unread')} onClick={() => flip(id, true, withIds)}>
        {withIds.length ? t('featureBoard.turnOnWith', { names: withIds.map((x) => nameOf(x)).join(t('listSep')) }) : t('featureBoard.turnOn')}
      </Btn>
    );

  const [icon, size] = iconOf(p.icon);
  const need: Array<{ key: string; value: ReactNode }> = [];
  if (reqs.length)
    need.push({
      key: t('featureBoard.needs'),
      value: (
        <>
          {reqs.map((r) => (
            <span key={r} className={styles.alts} data-miss={lacks.includes(r) || undefined}>
              <Chips ids={r.split('|').filter((a) => itemOf(a))} on={on} onPick={onPick} />
            </span>
          ))}
          {reqs.some((r) => r.includes('|')) && <small className={styles.anyNote}>{t('featureBoard.legend.join')}</small>}
        </>
      ),
    });
  if (drives.length)
    need.push({
      key: t('featureBoard.drives'),
      value: drives.map((d) => (
        <button key={d} type="button" className={styles.chip} data-on={on(d) || undefined} onClick={() => onPick(d)}>
          {named(d)}
        </button>
      )),
    });

  return (
    <div className={styles.detail} id={`set-${pluginKey(id)}`} data-nav-target={`set-${pluginKey(id)}`}>
      <div className={styles.scroll}>
        <header className={styles.dh}>
          <FeatureIcon name={icon} size={Math.round((size * 4) / 3)} tile="big" state={state} />
          <div className={styles.dt}>
            <h3 className={styles.dname}>
              {nameOf(id)}
              <InfoTip>{bandTip(id)}</InfoTip>
              <Pill tone={TAG_TONE[state]}>{t(`featureBoard.tagState.${state}`)}</Pill>
              {switching ? (
                <StatusTag state="waiting" label={t(switching.on ? 'feature.switching.on' : 'feature.switching.off')} />
              ) : f.state !== 'usable' && f.state !== 'off' && (
                <StatusTag
                  state={f.state === 'restart' ? 'waiting' : f.state === 'unknown' ? 'pending' : 'blocked'}
                  label={(id === 'screen_live' || f.missing.includes('screen_live')) && f.state === 'missing_account' ? t('feature.liveKey') : t(`feature.state.${f.state}`, { n: f.missing.length })}
                />
              )}
            </h3>
            <p className={styles.what}>{t(`band.${id}.desc`)}</p>
          </div>
        </header>
        <div className={styles.help}>
          {showcase.tour && (
            <Btn size="sm" variant="secondary" icon="play" onClick={() => startTour(showcase.tour!)}>
              {t('features:help.teach')}
            </Btn>
          )}
          <Btn size="sm" variant="secondary" icon="help" onClick={() => openHelp({ entryId: showcase.docId })}>
            {t('features:help.tabs.manual')}
          </Btn>
          {guide && (
            <Btn size="sm" variant="secondary" onClick={() => openHelp(guide)}>
              {t('featureBoard.guide')}
            </Btn>
          )}
        </div>
        {isOn && f.why && !switching && (
          <div className={styles.why}>
            <Why f={f} plugin={id} />
          </div>
        )}
        {isOn && f.state === 'missing_permission' && (
          <div className={styles.why}>
            {/* Screen Awareness keeps recording the front app and its time without them. */}
            <span>{t(id === 'screen_awareness' ? 'featureBoard.awarenessPermWhy' : 'featureBoard.permWhy', { perms: lacking.map((row) => row.label).join(t('listSep')) })}</span>
          </div>
        )}
        {id === 'card_game' && (
          <div className={styles.rows}>
            <SRowCompactScope>
              <FirstUseLine id={CARD_TABLE} missing={isOn && tableMissing} onChoose={() => void flip(id, true)} />
            </SRowCompactScope>
          </div>
        )}
        {need.length > 0 && <KV items={need} />}
        {stops.length > 0 && <p className={styles.warn}>{t('featureBoard.stops', { names: stops.map(named).join(t('listSep')) })}</p>}

        <h4 className={styles.sec}>
          {t('featureBoard.settings')}
          {!isOn && rows.length > 0 && <small>{t('featureBoard.settingsOff')}</small>}
        </h4>
        {isOn && rows.length ? (
          <div className={styles.rows}>
            <SRowCompactScope>
              <FeatureSettings plugin={id} services={services} components={components} />
            </SRowCompactScope>
          </div>
        ) : !isOn && rows.length ? (
          <>
            {/* Off: the rows' names only; their controls read and write nothing until it is on. */}
            <div className={styles.rows} data-off="">
              <SRowCompactScope>
                {rows.filter((r) => !OFF_ROWS.has(r)).map((r) => (
                  <SRow key={r} id={r} title={labelOf(r)} control={null} disabled disabledReason={t('featureBoard.settingsOff')} data-row={r} />
                ))}
              </SRowCompactScope>
            </div>
            {id === 'screen_awareness' && (
              <div className={styles.rows}>
                <SRowCompactScope>
                  <ExcludeList />
                  <ForgetRows />
                </SRowCompactScope>
              </div>
            )}
          </>
        ) : server ? (
          <div className={styles.rows}>
            <SRowCompactScope>
              <ConfigRow kind="json" text={configText.json(server)} />
              <ConfigRow kind="codex" text={configText.codex(server)} />
            </SRowCompactScope>
          </div>
        ) : (
          <p className={styles.none}>{t('featureBoard.noSettings')}</p>
        )}

        {entries.length > 0 && (
          <>
            <h4 className={styles.sec}>
              {t(isOn ? 'featureBoard.where' : 'featureBoard.whereOff')}
              {go && <span className={styles.secGo}>{go}</span>}
            </h4>
            <KV dim={!isOn} items={entries.map((e) => ({ key: e.place, value: e.what }))} />
          </>
        )}

        <h4 className={styles.sec}>{t('featureBoard.facts')}</h4>
        <KV
          items={[
            {
              key: t('featureBoard.perm'),
              value:
                missing.length || optional.length
                  ? [
                      ...missing.map((row) => <PermNeed key={row.kind} row={row} />),
                      ...optional.map((row) =>
                        (row.state === 'denied' || row.state === 'notDetermined') && !unconfirmed(row) ? (
                          <button key={`optional-${row.kind}`} type="button" className={styles.go} onClick={() => goRow(row.kind)}>
                            {t('featureBoard.permOptionalMissing', { perm: row.label })}
                          </button>
                        ) : (
                          <span key={`optional-${row.kind}`}>{t('featureBoard.permOptional', { perm: row.label })}</span>
                        ),
                      ),
                    ]
                  : t('featureBoard.permNone'),
            },
            {
              key: t('featureBoard.sends'),
              value: (
                <>
                  {sends.length ? sends.join(t('listSep')) : t('feature.pill.sendsNone')}{' '}
                  <Btn variant="link" size="sm" onClick={() => goRow('out')}>
                    {t('featureBoard.sendsWhere')}
                  </Btn>
                </>
              ),
            },
            {
              key: t('featureBoard.cost'),
              value: p.cost === 'none' ? t('featureBoard.costNone') : costText(p.cost, runtime),
            },
          ]}
        />
      </div>
      <div className={styles.act}>
        {/* A tour frames the switch alone. */}
        <span data-guide={`set-${pluginKey(id)}`} data-on={isOn}>
          {key}
        </span>
      </div>
    </div>
  );
}
