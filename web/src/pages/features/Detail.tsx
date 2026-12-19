import { useTranslation } from 'react-i18next';
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { navigate } from '../../shell/nav';
import { pluginKey, usePlugins, type PluginId } from '../../shell/plugins';
import { offReason, openable, PLUGIN_OPEN, switchRoute } from '../../shell/switches';
import { Btn, Icon, KV, Pill, SecHead, SRow, StatusTag } from '../../ui';
import { WhiteCapsule, YellowKey } from '../../ui/game';
import { BAND, sendsOf, Why } from '../settings/Band';
import { useSettings } from '../settings/ctx';
import { useFeature } from '../settings/featureState';
import { usePluginFlip, kernelKnown } from '../settings/flip';
import type { Components } from '../settings/groups/Components';
import { FeatureSettings, NO_ROWS } from '../settings/groups/FeatureRows';
import type { Services } from '../settings/groups/ServicesData';
import { featureRows, groupOf, labelOf } from '../settings/registry';
import { entriesOf, iconOf, nameOf } from './entries';
import type { FeatureGraph, FeatureItem } from './graph';
import styles from './board.module.css';

interface DetailProps {
  id: PluginId;
  graph: FeatureGraph;
  items: readonly FeatureItem[];
  /** The switches as saved. */
  on: (id: string) => boolean;
  services: Services;
  components: Components;
  /** Picks another node (a chip of 需要 or 带动). */
  onPick: (id: string) => void;
}

/** A plug-in on its own: its alternatives, each as a chip that picks its node, green while on, orange while off. */
function Chips({ ids, on, onPick }: { ids: readonly string[]; on: (id: string) => boolean; onPick: (id: string) => void }) {
  const { t } = useTranslation('settings');
  return ids.map((id, i) => (
    <span key={id} className={styles.alt}>
      {i > 0 && <em>{t('featureBoard.or')}</em>}
      <button type="button" className={styles.chip} data-on={on(id) || undefined} onClick={() => onPick(id)}>
        {nameOf(id)}
      </button>
    </span>
  ));
}

/**
 * The picked plug-in's details: what it does; what it needs and what it frees (and what turning it off stops); its own rows, greyed
 * while it is off; where it shows up once on; its permissions, what it sends and what it costs, a missing permission leading to
 * its grant; then one yellow key that turns it on (with its missing prerequisites) or off.
 */
export function FeatureDetail({ id, graph, items, on, services, components, onPick }: DetailProps) {
  const { t } = useTranslation(['settings', 'common']);
  const { model, perms, native, runtime, goRow } = useSettings();
  const running = usePlugins();
  const flip = usePluginFlip();
  const f = useFeature(id);
  const p = PLUGINS.find((x) => x.id === id)!;
  const state = graph.nodes.find((n) => n.id === id)?.state ?? 'off';
  const isOn = on(id);
  const reqs = p.requires as readonly string[];
  const unmet = reqs.filter((r) => !r.split('|').some(on));
  const drives = items.filter((it) => it.requires.some((r) => r.split('|').includes(id))).map((it) => it.id);
  // Turned off, these lose their last running prerequisite.
  const without = (x: string) => x !== id && on(x);
  const stops = isOn ? drives.filter((d) => on(d) && items.find((it) => it.id === d)!.requires.some((r) => r.split('|').includes(id) && !r.split('|').some(without))) : [];
  const rows = featureRows(id).filter((r) => groupOf(r) === 'perm');
  // harness_bridge's switch is the kernel picked on AI 引擎.
  const kernel = id === 'harness_bridge';
  const open = isOn || kernel;
  const entries = entriesOf(id);
  const to = PLUGIN_OPEN[id];
  const openOff = !openable(id, running) ? offReason(id) : f.state === 'missing_prerequisite' ? f.why : null;
  const go = to && (
    <Btn size="sm" go disabled={openOff != null} disabledReason={openOff ?? undefined} onClick={() => navigate(to)}>
      {t('common:actions.open')}
    </Btn>
  );

  const missing = (p.permissions as readonly string[]).flatMap((kind) => {
    const row = perms.find((r) => r.kind === kind);
    return row && row.state !== 'unsupported' ? [row] : [];
  });
  const sends = sendsOf(id, model.value);
  const withIds = unmet.map((r) => r.split('|')[0] as PluginId);
  const blocked = !native || ([id, ...withIds].includes('light_ai') && !kernelKnown(model, runtime));

  // Yellow is for turning on alone; what an on plug-in offers is a white capsule.
  let key;
  if (kernel)
    key = isOn ? (
      <WhiteCapsule label={t('featureBoard.pickKernel')} icon="kernel" size="lg" onClick={() => navigate(switchRoute('harness_bridge'))} />
    ) : (
      <YellowKey label={t('featureBoard.pickKernel')} icon="kernel" onClick={() => navigate(switchRoute('harness_bridge'))} />
    );
  else if (isOn) key = <WhiteCapsule label={t('featureBoard.turnOff')} icon="power" size="lg" disabled={blocked} disabledReason={t('bandRow.unread')} onClick={() => flip(id, false)} />;
  else
    key = (
      <YellowKey
        label={withIds.length ? t('featureBoard.turnOnWith', { names: withIds.map(nameOf).join(t('listSep')) }) : t('featureBoard.turnOn')}
        icon="power"
        disabled={blocked}
        disabledReason={t('bandRow.unread')}
        onClick={() => flip(id, true, withIds)}
      />
    );

  return (
    <div className={styles.detail} id={`set-${pluginKey(id)}`} data-nav-target={`set-${pluginKey(id)}`}>
      <div className={styles.scroll}>
        <header className={styles.dh}>
          <span className={styles.big} data-state={state}>
            <Icon name={iconOf(id)} size={24} />
          </span>
          <div className={styles.dt}>
            <h3 className={styles.dname}>
              {labelOf(pluginKey(id))}
              <span className={styles.tag} data-state={state}>
                {t(`featureBoard.state.${state}`)}
              </span>
              {f.state === 'restart' && <StatusTag state="waiting" label={t('feature.state.restart')} />}
            </h3>
            <p className={styles.what}>{BAND[id].desc}</p>
          </div>
        </header>
        {isOn && f.why && (
          <div className={styles.why}>
            <Why f={f} plugin={id} />
          </div>
        )}

        {reqs.length > 0 && (
          <div className={styles.need}>
            <span className={styles.k}>{t('featureBoard.needs')}</span>
            {reqs.map((r) => (
              <span key={r} className={styles.alts} data-miss={unmet.includes(r) || undefined}>
                <Chips ids={r.split('|').filter((a) => items.some((it) => it.id === a))} on={on} onPick={onPick} />
              </span>
            ))}
          </div>
        )}
        {drives.length > 0 && (
          <div className={styles.need}>
            <span className={styles.k}>{t('featureBoard.drives')}</span>
            <span className={styles.alts}>
              {drives.map((d) => (
                <button key={d} type="button" className={styles.chip} data-on={on(d) || undefined} onClick={() => onPick(d)}>
                  {nameOf(d)}
                </button>
              ))}
            </span>
          </div>
        )}
        {stops.length > 0 && <p className={styles.warn}>{t('featureBoard.stops', { names: stops.map(nameOf).join(t('listSep')) })}</p>}

        <SecHead title={t('featureBoard.settings')} right={open ? undefined : t('featureBoard.settingsOff')} />
        <div className={styles.rows}>
          {open ? (
            NO_ROWS.has(id) ? (
              <p className={styles.none}>{t('featureBoard.noSettings')}</p>
            ) : (
              <FeatureSettings plugin={id} services={services} components={components} />
            )
          ) : rows.length ? (
            // Off: the rows' names only; their controls read and write nothing until it is on.
            rows.map((r) => <SRow key={r} id={r} title={labelOf(r)} control={null} disabled disabledReason={t('featureBoard.settingsOff')} data-row={r} />)
          ) : (
            <p className={styles.none}>{t('featureBoard.noSettings')}</p>
          )}
        </div>

        {entries.length > 0 && (
          <>
            <SecHead title={t(isOn ? 'featureBoard.where' : 'featureBoard.whereOff')} right={go} />
            <dl className={styles.ent} data-off={!isOn || undefined}>
              {entries.map((e) => (
                <div key={`${e.place}${e.what}`}>
                  <dt>{e.place}</dt>
                  <dd>{e.what}</dd>
                </div>
              ))}
            </dl>
          </>
        )}

        <SecHead title={t('featureBoard.facts')} />
        <KV
          look="row"
          items={[
            {
              key: t('featureBoard.perm'),
              value: missing.length ? (
                <span className={styles.alts}>
                  {missing.map((row) =>
                    row.state === 'granted' ? (
                      <Pill key={row.kind}>{t('feature.pill.granted', { perm: row.label })}</Pill>
                    ) : row.state === 'loading' || row.state === 'unread' ? (
                      <Pill key={row.kind} dashed>
                        {row.label}
                      </Pill>
                    ) : (
                      <button key={row.kind} type="button" className={styles.go} onClick={() => goRow(row.kind)}>
                        <Pill tone="warn">{t('feature.pill.grant', { perm: row.label })}</Pill>
                      </button>
                    ),
                  )}
                </span>
              ) : (
                t('featureBoard.permNone')
              ),
            },
            { key: t('featureBoard.sends'), value: sends.length ? sends.join(t('listSep')) : t('feature.pill.sendsNone') },
            { key: t('featureBoard.cost'), value: p.cost === 'none' ? t('featureBoard.costNone') : t(`feature.cost.${p.cost as Exclude<typeof p.cost, 'none'>}`) },
          ]}
        />
      </div>
      <div className={styles.act}>{key}</div>
    </div>
  );
}
