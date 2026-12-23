import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { type PluginId, PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { getBridge } from '../../bridge';
import { put } from '../../bridge/agentd';
import { CARD_TABLE } from '../../../../protocol/ui-bridge/components.mts';
import type { ObservationPausedResponse } from '../../bridge/agentd-routes.generated';
import { appNow } from '../../bridge/clock';
import { shellPlatform } from '../../bridge/platformText';
import { paused } from '../../domain/bodies';
import { isoToMsOrNull } from '../../domain/units';
import { errText } from '../../features/error/errText';
import { useCopy } from '../../features/trace/CodeBlock';
import { navigate } from '../../shell/nav';
import { toast } from '../../shell/toast';
import { pluginKey, usePlugins } from '../../shell/plugins';
import { kernelOff, offReason, openable, PLUGIN_OPEN, pluginSaveChanges, switchRoute } from '../../shell/switches';
import { openHelp } from '../../features/help';
import { CodexSchematic, guideOf, SHOWCASE_ITEMS } from '../../features/codex';
import { startTour } from '../../guide/GuideLayer';
import { Btn, Pill, SRow, SRowCompactScope, StatusTag } from '../../ui';
import { FeatureIcon, SideKV } from '../../ui/game';
import { sendsOf, Why } from '../settings/Band';
import { useSettings } from '../settings/ctx';
import { useFeature } from '../settings/featureState';
import { usePluginFlip, kernelKnown, switchingOf } from '../settings/flip';
import { FirstUseLine } from '../settings/firstUse';
import { permMissingText, unconfirmed } from '../settings/perms';
import { type Components, useMissing } from '../settings/groups/Components';
import { ForgetRows } from '../settings/groups/Data';
import { FeatureSettings, NO_ROWS } from '../settings/groups/FeatureRows';
import type { Services } from '../settings/groups/ServicesData';
import { featureRows, groupOf, labelOf, OFF_ROWS } from '../settings/registry';
import { costText, entriesOf, iconOf, nameOf, type FeatureEntry } from './entries';
import { TAG_TONE, unmet, type FeatureGraph } from './graph';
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

/** 暂停观察 1 小时 beside 关闭, 继续观察 while a pause lasts: the `PUT /observation/paused` her wheel's 暂停观察 sends. */
function ObservePause() {
  const { t } = useTranslation('settings');
  // The shell's end covers quiet's too.
  const [until, setUntil] = useState<number | null>(null);
  useEffect(() => getBridge().desktop.onState((s) => setUntil(s.pausedUntil ?? null)), []);
  const on = until !== null && until > appNow();
  // At the end the button turns back without waiting for the shell's next state.
  useEffect(() => {
    if (until === null || until <= appNow()) return;
    const timer = setTimeout(() => setUntil(null), until - appNow());
    return () => clearTimeout(timer);
  }, [until]);
  const send = (minutes: number) =>
    put<ObservationPausedResponse>('/observation/paused', paused(minutes)).then(
      (r) => {
        const end = isoToMsOrNull(r.paused_until);
        setUntil(end);
        if (minutes === 0 && end !== null && end > appNow()) toast(t('featureBoard.observeHeld', { time: formatClock(end) }), { severity: 'warning' });
      },
      (e: unknown) => toast(t(minutes ? 'featureBoard.observePauseFailed' : 'featureBoard.observeResumeFailed', { reason: errText(e) }), { severity: 'danger' }),
    );
  return (
    <Btn variant="secondary" size="lg" tail={false} onClick={() => send(on ? 0 : 60)}>
      {on ? t('featureBoard.observeResume', { time: formatClock(until) }) : t('featureBoard.observePause')}
    </Btn>
  );
}

/** The `agentic-complex` program 外部智能体接入 puts in the support dir's `bin`, found from the log folder beside it; null until read. */
function useCliPath(want: boolean): string | null {
  const [path, setPath] = useState<string | null>(null);
  useEffect(() => {
    if (!want) return;
    let live = true;
    getBridge().logs.sources().then(
      ({ dirs }) => {
        const windows = shellPlatform() === 'windows', sep = windows ? '\\' : '/';
        const support = dirs.support.slice(0, dirs.support.lastIndexOf(sep));
        if (live && support) setPath(`${support}${sep}bin${sep}agentic-complex${windows ? '.cmd' : ''}`);
      },
      () => {},
    );
    return () => void (live = false);
  }, [want]);
  return want ? path : null;
}

function CliRow({ path }: { path: string }) {
  const { t } = useTranslation(['settings', 'common', 'features']);
  const { copied, copy } = useCopy(path);
  return (
    <SRow
      id="external-cli"
      title={t('featureBoard.cliPath')}
      control={
        <Btn size="sm" variant="ghost" icon="copy" onClick={copy}>
          {copied ? t('features:help.codeCopied') : t('common:actions.copy')}
        </Btn>
      }
    >
      <code className={styles.path}>{path}</code>
    </SRow>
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
  const pi = String(model.value('kernel') ?? runtime?.selected ?? 'pi') === 'pi';
  // 「AI 对话」 is on only with every plug-in its kernel runs on, as its card's switch reads it.
  const isOn = id === 'light_ai' ? !kernelOff(pi, on) : on(id);
  // The program is there only while the feature is on.
  const cli = useCliPath(id === 'external_access' && isOn);
  const reqs = p.requires as readonly string[];
  const lacks = unmet(reqs, on);
  const drives = items.filter((it) => it.requires.some((r) => r.split('|').includes(id))).map((it) => it.id);
  const itemOf = (x: string) => items.find((it) => it.id === x);
  const named = (x: string) => nameOf(x, itemOf(x)?.user);
  // Turned off, these lose their last running prerequisite; 「AI 对话」 takes harness_bridge off with it.
  const off = new Set(Object.keys(pluginSaveChanges(id, false, pi)));
  const without = (x: string) => !off.has(pluginKey(x as PluginId)) && on(x);
  const stops = isOn
    ? [
        ...(id === 'light_ai' && on('harness_bridge') ? ['harness_bridge'] : []),
        ...drives.filter((d) => on(d) && itemOf(d)!.requires.some((r) => r.split('|').includes(id) && !r.split('|').some(without))),
      ]
    : [];
  const rows = featureRows(id).filter((r) => groupOf(r) === 'perm');
  // harness_bridge's switch is the kernel picked on AI 引擎.
  const kernel = id === 'harness_bridge';
  const open = isOn || kernel;
  const entries = entriesOf(itemOf(id)!);
  const to = PLUGIN_OPEN[id];
  const showcase = SHOWCASE_ITEMS.find((s) => s.id === id);
  const tierLabel = t(`featureBoard.tier.${showcase?.tier ?? 'account'}`);
  // 开箱即用 beside 服务未连接 would read as a contradiction.
  const tierShown = !(showcase?.tier === 'ready' && f.state === 'missing_service');
  const guide = showcase ? guideOf(showcase, model.value('voiceProvider')) : null;
  const openOff = !openable(id, running) ? offReason(id) : f.state === 'missing_prerequisite' ? f.why : null;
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
  const blocked = !native || ([id, ...withIds].includes('light_ai') && !kernelKnown(model, runtime));

  // Yellow is for turning on alone; what an on plug-in offers is a white capsule.
  let key;
  if (kernel)
    key = (
      <Btn variant={isOn ? undefined : 'primary'} size="lg" minWidth={180} go onClick={() => navigate(switchRoute('harness_bridge'))}>
        {t('featureBoard.pickKernel')}
      </Btn>
    );
  else if (isOn)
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
              <Pill tone={TAG_TONE[state]}>{t(`featureBoard.tagState.${state}`)}</Pill>
              {tierShown && <Pill tone="neutral">{tierLabel}</Pill>}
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
        {showcase && (
          <div className={styles.codexBox}>
            <div className={styles.codexVisual}>
              <CodexSchematic id={id} />
            </div>
            <div className={styles.codexActs}>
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
          </div>
        )}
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
        {need.length > 0 && <SideKV look="need" items={need} />}
        {stops.length > 0 && <p className={styles.warn}>{t('featureBoard.stops', { names: stops.map(named).join(t('listSep')) })}</p>}

        <h4 className={styles.sec}>
          {t('featureBoard.settings')}
          {!open && rows.length > 0 && <small>{t('featureBoard.settingsOff')}</small>}
        </h4>
        {open && !NO_ROWS.has(id) ? (
          <div className={styles.rows}>
            <SRowCompactScope>
              <FeatureSettings plugin={id} services={services} components={components} />
            </SRowCompactScope>
          </div>
        ) : !open && rows.length ? (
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
                  <ForgetRows />
                </SRowCompactScope>
              </div>
            )}
          </>
        ) : cli ? (
          <div className={styles.rows}>
            <SRowCompactScope>
              <CliRow path={cli} />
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
            <SideKV look="place" dim={!isOn} items={entries.map((e) => ({ key: e.place, value: e.what }))} />
          </>
        )}

        <h4 className={styles.sec}>{t('featureBoard.facts')}</h4>
        <SideKV
          look="facts"
          items={[
            {
              key: t('featureBoard.perm'),
              value:
                missing.length || optional.length
                  ? [
                      ...missing.map((row) =>
                        row.state === 'granted' ? (
                          <span key={row.kind}>{t('feature.pill.granted', { perm: row.label })}</span>
                        ) : row.state === 'loading' || row.state === 'unread' ? (
                          <span key={row.kind}>{row.label}</span>
                        ) : (
                          <button key={row.kind} type="button" className={styles.go} onClick={() => goRow(row.kind)}>
                            {permMissingText(row)}
                          </button>
                        ),
                      ),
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
        {id === 'screen_awareness' && isOn && <ObservePause />}
        {/* A tour frames the switch alone; it reads here whether the feature is saved on. */}
        <span data-guide={`set-${pluginKey(id)}`} data-guide-switch={isOn ? 'on' : 'off'}>
          {key}
        </span>
      </div>
    </div>
  );
}
