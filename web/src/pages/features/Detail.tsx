import { Fragment, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useHotkeyLabels } from '../../shell/hotkeys';
import { type PluginId, PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { getBridge } from '../../bridge';
import { CARD_TABLE, SERVICE_COMPONENT } from '../../../../protocol/ui-bridge/components.mts';
import { shellPlatform } from '../../bridge/platformText';
import i18next, { tKey } from '../../i18n';
import { useCopy } from '../../features/trace/CodeBlock';
import { navigate } from '../../shell/nav';
import { pluginKey, usePlugins } from '../../shell/plugins';
import { offReason, PLUGIN_OPEN, prerequisiteReason, unmet } from '../../shell/switches';
import { openHelp } from '../../features/help';
import { guideOf, SHOWCASE_ITEMS } from '../../features/codex/showcase';
import { startTour } from '../../guide/GuideLayer';
import { Btn, SRow, StatusTag } from '../../ui';
import { bandTip, sendsOf, Why } from '../settings/Band';
import { useSettings } from '../settings/ctx';
import { ExcludeList } from '../settings/ExcludeList';
import { useFeature } from '../settings/featureState';
import { FIRST_USE, usePluginFlip, switchingOf } from '../settings/flip';
import { FirstUseLine } from '../settings/firstUse';
import { permMissingText, type PermRow, unconfirmed } from '../settings/perms';
import { nameOf as componentName } from '../../domain/components';
import { type Components, useFirstUses, useMissing } from '../settings/groups/Components';
import { ForgetRows } from '../settings/groups/Data';
import { PilotRows } from '../settings/groups/Pilots';
import { FeatureSettings } from '../settings/groups/FeatureRows';
import type { Services } from '../settings/groups/ServicesData';
import { featureRows, featureRowShown, groupOf, labelOf, OFF_ROWS } from '../settings/registry';
import { costText, entriesOf, iconOf, nameOf, type FeatureEntry } from './entries';
import { DetailFrame, Part, type FrameState } from './DetailFrame';
import type { FeatureGraph } from './graph';
import styles from './board.module.css';

interface DetailProps {
  id: PluginId;
  graph: FeatureGraph;
  items: readonly FeatureEntry[];
  on: (id: string) => boolean;
  services: Services;
  components: Components;
  frame: FrameState;
  /** A card table was asked for and its art is not there: asks to download it. */
  asked: boolean;
  onPick: (id: string) => void;
}

/** A feature named in the details; it leads to that one's own. */
export function MateChip({ id, name, lit, onPick }: { id: string; name: string; lit: boolean; onPick: (id: string) => void }) {
  return (
    <button type="button" className={styles.chip} data-on={lit || undefined} onClick={() => onPick(id)}>
      {name}
    </button>
  );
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

/** `<a>.<b>` of the texts of what two features do together; it reads from either side. */
const pairOf = (a: string, b: string) => ((PLUGINS.find((p) => p.id === a)?.works_with as readonly string[] | undefined)?.includes(b) ? `${a}.${b}` : `${b}.${a}`);

/** The picked feature's details. Its rows are greyed while it is off; a prerequisite that is off can be turned on along with it. */
export function FeatureDetail({ id, graph, items, on, services, components, frame, asked, onPick }: DetailProps) {
  const { t } = useTranslation(['settings', 'common', 'features', 'settingsGroups']);
  const keys = useHotkeyLabels();
  const { model, perms, native, runtime, goRow } = useSettings();
  const running = usePlugins();
  const flip = usePluginFlip();
  const f = useFeature(id);
  const firstUse = FIRST_USE[id];
  const tableMissing = useMissing(CARD_TABLE);
  // Its download failed or cannot be had.
  const failed = useFirstUses((s) => (firstUse ? s[firstUse]?.note !== undefined : false));
  const switching = switchingOf(model).find((s) => s.id === id);
  const p = PLUGINS.find((x) => x.id === id)!;
  const node = graph.nodes.find((n) => n.id === id)!;
  const isOn = on(id);
  // The program is there only while the feature is on.
  const server = useMcpServer(id === 'external_access' && isOn);
  // A link from a table that could not open: asked at once.
  useEffect(() => {
    if (asked) void flip(id, true);
  }, [asked]);
  const reqs = p.requires as readonly string[];
  const lacks = unmet(reqs, on);
  const itemOf = (x: string) => items.find((it) => it.id === x);
  const named = (x: string) => nameOf(x, itemOf(x)?.user);
  // Turned off, these lose their last running prerequisite.
  const stops = isOn
    ? items.filter((it) => on(it.id) && it.requires.some((r) => r.split('|').includes(id) && !r.split('|').some((x) => x !== id && on(x)))).map((it) => named(it.id))
    : [];
  const rows = featureRows(id).filter((r) => groupOf(r) === 'features' && featureRowShown(r, model.vals, services.records.data));
  const to = PLUGIN_OPEN[id];
  const showcase = SHOWCASE_ITEMS.find((s) => s.id === id)!;
  const guide = guideOf(showcase, model.value('voiceProvider'));
  const openOff = !running[id] ? offReason(id) : f.state === 'missing_prerequisite' ? f.why : null;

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
  const names = withIds.map((x) => nameOf(x)).join(t('listSep'));

  const notice = [
    lacks.length > 0 && (
      <p key="needs" className={styles.warn}>
        <span>{prerequisiteReason(lacks)}</span>
        <Btn size="sm" disabled={!native} disabledReason={t('bandRow.unread')} onClick={() => void (isOn ? flip(withIds[0]!, true, withIds.slice(1)) : flip(id, true, withIds))}>
          {t(isOn ? 'featureBoard.turnOnThat' : 'featureBoard.turnOnWith', { names })}
        </Btn>
      </p>
    ),
    lacks.length === 0 && isOn && f.why && f.state !== 'unknown' && !switching && (
      <div key="why" className={styles.warn}>
        <Why f={f} plugin={id} />
      </div>
    ),
    isOn && f.state === 'missing_permission' && (
      <div key="perms" className={styles.warn}>
        {/* Screen Awareness keeps recording the front app and its time without them. */}
        <span>{t(id === 'screen_awareness' ? 'featureBoard.awarenessPermWhy' : 'featureBoard.permWhy', { perms: lacking.map((row) => row.label).join(t('listSep')) })}</span>
        {lacking.map((row) => <PermNeed key={row.kind} row={row} />)}
      </div>
    ),
    firstUse && (
      <FirstUseLine key="first" id={firstUse} missing={firstUse === CARD_TABLE && isOn && tableMissing} onChoose={() => void flip(id, true)}>
        {firstUse !== CARD_TABLE && failed && (
          <Btn size="sm" variant="secondary" onClick={() => void flip(id, true, [], true)}>
            {t('settingsGroups:components.firstUse.ownServer')}
          </Btn>
        )}
      </FirstUseLine>
    ),
  ].filter(Boolean);

  const mark = switching ? (
    <StatusTag state="waiting" label={t(switching.on ? 'feature.switching.on' : 'feature.switching.off')} />
  ) : f.state === 'restart' || f.state === 'unknown' ? (
    <StatusTag state={f.state === 'restart' ? 'waiting' : 'pending'} label={t(`feature.state.${f.state}`, { n: 0 })} />
  ) : undefined;

  const does = (['a', 'b', 'c'] as const).flatMap((k) => {
    const at = `settings:featureBoard.does.${id}.${k}`;
    return i18next.exists(`${at}.k`) ? [{ key: k, name: tKey(`${at}.k` as 'settings:featureBoard.does.light_ai.a.k'), value: tKey(`${at}.v` as 'settings:featureBoard.does.light_ai.a.v') }] : [];
  });
  const needs = [
    ...(id === 'voice'
      ? [
          { key: 'hear', name: t('featureBoard.needsVoice.hear'), value: t('featureBoard.needsVoice.hearText') },
          { key: 'talk', name: t('featureBoard.needsVoice.talk'), value: t('featureBoard.needsVoice.talkText') },
        ]
      : []),
    ...(reqs.length
      ? [{
          key: 'needs',
          name: t('featureBoard.needs'),
          value: reqs.map((r) => (
            <span key={r} className={styles.alts}>
              {r.split('|').filter(itemOf).map((a, i) => (
                <Fragment key={a}>
                  {i > 0 && <em>{t('featureBoard.or')}</em>}
                  <MateChip id={a} name={nameOf(a)} lit={on(a)} onPick={onPick} />
                </Fragment>
              ))}
            </span>
          )),
        }]
      : []),
    ...(id === 'motion_generation' ? [{ key: 'part', name: componentName(SERVICE_COMPONENT.motion)!, value: t('settingsGroups:components.motion.needs') }] : []),
    ...(id === 'motion_capture' ? [{ key: 'part', name: componentName(SERVICE_COMPONENT.mocap)!, value: t('settingsGroups:components.mocap.needs') }] : []),
    {
      key: 'perm',
      name: t('featureBoard.perm'),
      value: missing.length || optional.length ? (
        <span className={styles.alts}>
          {missing.map((row) => <PermNeed key={row.kind} row={row} />)}
          {optional.map((row) =>
            (row.state === 'denied' || row.state === 'notDetermined') && !unconfirmed(row) ? (
              <button key={`optional-${row.kind}`} type="button" className={styles.go} onClick={() => goRow(row.kind)}>
                {t('featureBoard.permOptionalMissing', { perm: row.label })}
              </button>
            ) : (
              <span key={`optional-${row.kind}`}>{t('featureBoard.permOptional', { perm: row.label })}</span>
            ),
          )}
        </span>
      ) : t('featureBoard.permNone'),
    },
  ];
  const mates = (
    <Part
      mates
      title={t('featureBoard.intro.with')}
      rows={graph.links
        .flatMap(([a, b]) => (a === id ? [b] : b === id ? [a] : []))
        .map((m) => ({ key: m, name: <MateChip id={m} name={named(m)} lit={on(m)} onPick={onPick} />, value: tKey(`settings:featureBoard.with.${pairOf(id, m)}` as 'settings:featureBoard.with.voice.light_ai') }))}
    />
  );

  return (
    <DetailFrame
      {...frame}
      anchor={`set-${pluginKey(id)}`}
      name={nameOf(id)}
      icon={iconOf(p.icon)}
      state={node.state}
      what={t(`band.${id}.desc`)}
      tip={bandTip(id)}
      mark={mark}
      power={{ on: isOn, disabled: !native, disabledReason: t('bandRow.unread'), onChange: (next) => void flip(id, next) }}
      notice={notice.length > 0 && notice}
      links={
        <>
          {showcase.tour && <Btn size="sm" onClick={() => startTour(showcase.tour!)}>{t('features:help.teach')}</Btn>}
          <Btn size="sm" onClick={() => openHelp({ entryId: showcase.docId })}>{t('features:help.tabs.manual')}</Btn>
          {guide && <Btn size="sm" onClick={() => openHelp(guide)}>{t('featureBoard.guide')}</Btn>}
        </>
      }
      first={isOn && (rows.length > 0 || id === 'external_access') ? 'set' : 'intro'}
      aside={frame.mode === 'full' && mates}
      intro={
        <>
          <Part title={t('featureBoard.intro.does')} rows={does} />
          <Part title={t('featureBoard.intro.needs')} rows={needs} />
          {stops.length > 0 && <p className={styles.stops}>{t('featureBoard.stops', { names: stops.join(t('listSep')) })}</p>}
          {frame.mode !== 'full' && mates}
          <Part
            title={t('featureBoard.intro.send')}
            rows={[
              {
                key: 'sends',
                name: t('featureBoard.sends'),
                value: (
                  <>
                    {sends.length ? sends.join(t('listSep')) : t('feature.pill.sendsNone')}{' '}
                    <Btn variant="link" size="sm" onClick={() => goRow('out')}>
                      {t('featureBoard.sendsWhere')}
                    </Btn>
                  </>
                ),
              },
              { key: 'cost', name: t('featureBoard.cost'), value: p.cost === 'none' ? t('featureBoard.costNone') : costText(p.cost, runtime) },
            ]}
          />
          <Part
            title={t(isOn ? 'featureBoard.where' : 'featureBoard.whereOff')}
            end={to && (
              <Btn size="sm" go disabled={openOff != null} disabledReason={openOff ?? undefined} onClick={() => navigate(to)}>
                {t('common:actions.open')}
              </Btn>
            )}
            rows={entriesOf(itemOf(id)!, keys.hk_new).map((e, i) => ({ key: String(i), name: e.place, value: e.what }))}
          />
        </>
      }
      settings={
        isOn && rows.length ? (
          <div className={styles.rows}>
            <FeatureSettings plugin={id} services={services} components={components} />
          </div>
        ) : !isOn && rows.length ? (
          <>
            <p className={styles.none}>{t('featureBoard.settingsOff')}</p>
            {/* Off: the rows' names only; their controls read and write nothing until it is on. */}
            <div className={styles.rows} data-off="">
              {rows.filter((r) => !OFF_ROWS.has(r)).map((r) => (
                <SRow key={r} id={r} title={labelOf(r)} control={null} disabled disabledReason={t('featureBoard.settingsOff')} data-row={r} />
              ))}
            </div>
            {id === 'screen_awareness' && (
              <div className={styles.rows}>
                <ExcludeList />
                <ForgetRows />
              </div>
            )}
          </>
        ) : isOn && id === 'external_access' ? (
          <div className={styles.rows}>
            <PilotRows />
            {server && <ConfigRow kind="json" text={configText.json(server)} />}
            {server && <ConfigRow kind="codex" text={configText.codex(server)} />}
          </div>
        ) : (
          <p className={styles.none}>{t('featureBoard.noSettings')}</p>
        )
      }
    />
  );
}
