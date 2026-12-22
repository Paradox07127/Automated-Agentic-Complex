import { useContext, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { type PluginId, PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { hotkeyText } from '../../bridge/platformText';
import type { VisualStateKey } from '../../domain';
import i18next from '../../i18n';
import { Btn, Fold, InfoTip, Pill, StatusTag } from '../../ui';
import { navigate } from '../../shell/nav';
import { pluginKey, usePlugins } from '../../shell/plugins';
import { eitherText, PLUGIN_OPEN, pluginBlock, unmetRequires } from '../../shell/switches';
import { useControls } from './controls';
import { useSettings } from './ctx';
import { FeatureCards, FeatureServices, useFeature, type Feature, type FeatureStateId } from './featureState';
import { cardOf, labelOf, REGISTRY } from './registry';
import band from './band.module.css';
import card from './card.module.css';
import styles from './rows.module.css';

const bandText = (id: PluginId) => ({
  get desc() {
    return i18next.t(`settings:band.${id}.desc`);
  },
  get tip() {
    return i18next.t(`settings:band.${id}.tip`);
  },
});

/** `desc`, the line under the name, says in one sentence what switching it on gives; `tip`, the ⓘ, says what it reads and sends, what it needs and costs, and that it waits for a restart. */
export const BAND: Record<PluginId, { desc: string; tip: string }> = Object.fromEntries(PLUGINS.map((p) => [p.id, bandText(p.id)])) as Record<PluginId, { desc: string; tip: string }>;

const TONE: Record<FeatureStateId, VisualStateKey> = {
  usable: 'ok',
  off: 'idle',
  restart: 'waiting',
  missing_permission: 'blocked',
  missing_prerequisite: 'blocked',
  missing_account: 'blocked',
  missing_service: 'blocked',
  unknown: 'pending',
};

/** The outbound kinds a finer switch narrows: left out while it is off. */
const NARROWED: ReadonlySet<string> = new Set(['wintext', 'web', 'typing', 'actions', 'shot', 'bgshot', 'agent_sessions']);
/** Outbound kinds the 外发总览 already names. */
const OUTBOUND_LABEL: Readonly<Record<string, () => string>> = {
  shot: () => i18next.t('settings:outbound.shot'),
  bgshot: () => i18next.t('settings:outbound.bgshot'),
  wintext: () => i18next.t('settings:outbound.wintext'),
  web: () => i18next.t('settings:outbound.web'),
  typing: () => i18next.t('settings:outbound.typing'),
  agent_sessions: () => i18next.t('plugins:coding_sessions'),
};

interface BandProps {
  plugin: PluginId;
  /** The child rows' names, for the folded line while the capability is off. */
  fold?: string;
  /** Override whether child rows show (onboarding reads saved config directly instead of running plug-ins). */
  open?: boolean;
  /** 重启后台服务 beside the restart mark; the first-run guide, which may not restart it, offers its own 重新连接. */
  restartable?: boolean;
  /** The capability's one reading, saved on and off with it: no row of its own. */
  also?: string;
  /** Runs as the user flips the switch, with its save, for a value agentd keeps rather than config.json. */
  onFlip?: (on: boolean, saved: void | Promise<boolean>) => void;
  /** A switch of its own in place of the plug-in's: 「AI 对话」 turns two plug-ins on and off. */
  control?: ReactNode;
  /** The plug-in whose state, needs and costs the card shows, when not `plugin`. */
  stateOf?: PluginId;
  children?: ReactNode;
}

/** A clickable tag that leads to the row that fixes or sets it. */
function Go({ to, title, tone = 'attention', children }: { to: string; title?: string; tone?: 'attention' | 'paper'; children: string }) {
  const { goRow } = useSettings();
  return (
    <button type="button" className={band.go} title={title} onClick={() => goRow(to)}>
      <Pill tone={tone}>{children}</Pill>
    </button>
  );
}

/** What a plug-in sends out (plugins.json `outbound`), less what its finer switches hold back now. */
export function sendsOf(plugin: PluginId, value: (id: string) => unknown): string[] {
  const p = PLUGINS.find((x) => x.id === plugin)!;
  // Window text is Screen Awareness's switch: Read My Screen sends the window it reads whatever that switch says.
  const narrowed = (k: string) => NARROWED.has(k) && (k !== 'wintext' || (p.web.settings as readonly string[]).includes('perm.wintext'));
  return (p.outbound as readonly string[])
    .filter((k) => !narrowed(k) || value(k) !== false)
    // Window text at 仅应用状态 sends no text.
    .filter((k) => !narrowed(k) || k !== 'wintext' || value('grain') !== 'status')
    .map((k) => OUTBOUND_LABEL[k]?.() ?? i18next.t(`settings:feature.outbound.${k as 'collaboration' | 'kernel' | 'tts' | 'motion' | 'mocap' | 'activity'}`));
}

/** The card's tags, all from protocol/plugins/plugins.json: each permission, each prerequisite, what it sends, what it costs and its hot keys. */
function Tags({ plugin }: { plugin: PluginId }) {
  const { t } = useTranslation('settings');
  const { perms, model, native } = useSettings();
  const running = usePlugins();
  const p = PLUGINS.find((x) => x.id === plugin)!;
  const unmet = unmetRequires(plugin, running);
  const sends = sendsOf(plugin, model.value);
  const keys = (p.web.settings as readonly string[])
    .filter((s) => s.startsWith('keys.'))
    .map((s) => s.slice('keys.'.length))
    .filter((id) => REGISTRY.some((r) => r.id === id));
  return (
    <div className={band.tags}>
      {(p.permissions as readonly string[]).map((kind) => {
        const row = perms.find((r) => r.kind === kind);
        if (!row || row.state === 'unsupported') return null;
        if (row.state === 'granted') return <Pill key={kind}>{t('feature.pill.granted', { perm: row.label })}</Pill>;
        if (row.state === 'loading' || row.state === 'unread') return <Pill key={kind} dashed>{row.label}</Pill>;
        return (
          <Go key={kind} to={kind}>
            {t('feature.pill.grant', { perm: row.label })}
          </Go>
        );
      })}
      {(p.requires as readonly string[]).map((item) => {
        const name = eitherText(item);
        return !unmet.includes(item) ? (
          <Pill key={item}>{t('feature.pill.needOn', { name })}</Pill>
        ) : (
          <Go key={item} to={pluginKey(item.split('|')[0] as PluginId)}>
            {t('feature.pill.needOff', { name })}
          </Go>
        );
      })}
      <Pill>{sends.length ? t('feature.pill.sends', { what: sends.join(t('listSep')) }) : t('feature.pill.sendsNone')}</Pill>
      {p.cost !== 'none' && <Pill>{t(`feature.cost.${p.cost as Exclude<typeof p.cost, 'none'>}`)}</Pill>}
      {keys.map((id) => {
        const saved = model.value(id);
        const combo = typeof saved === 'string' ? saved : String(native?.rows[id]?.default ?? '');
        return (
          <Go key={id} to={id} title={labelOf(id)} tone="paper">
            {combo ? t('feature.pill.hotkey', { key: hotkeyText(combo) }) : t('feature.pill.hotkeyUnset')}
          </Go>
        );
      })}
    </div>
  );
}

/** Why the card cannot be used, with the way to fix it: the account on AI 引擎, or the service set up in this card. */
export function Why({ f, plugin }: { f: Feature; plugin: PluginId }) {
  const { t } = useTranslation('settings');
  const { goRow } = useSettings();
  if (!f.why) return null;
  const service = f.missing[0];
  const card = service?.startsWith('tts') ? 'svc_tts' : `svc_${service}`;
  // The voice card shows the address of the interface picked, whichever of its services that is.
  const connect = () => {
    goRow(card);
    requestAnimationFrame(() => document.querySelector<HTMLInputElement>(`[data-row^="${card}_"][data-row$="_url"] input`)?.focus());
  };
  return (
    <div className={band.why}>
      <span>{f.why}</span>
      {f.state === 'missing_account' && plugin !== 'screen_live' && (
        <Btn variant="link" size="sm" onClick={() => goRow(service === 'screen_live' ? 'plugins.screen_live' : 'kcur')}>
          {service === 'screen_live' ? i18next.t('plugins:screen_live') : t('feature.action.account')}
        </Btn>
      )}
      {f.state === 'missing_service' && service && (
        <Btn variant="link" size="sm" onClick={connect}>
          {t('feature.action.service')}
        </Btn>
      )}
    </div>
  );
}

/** 重启后台服务, beside the mark of a switch saved but not yet run. */
function Restart() {
  const { t } = useTranslation(['settings', 'common']);
  const { model, agentdOff } = useSettings();
  return (
    <Btn size="sm" loading={model.restarting} disabled={agentdOff} disabledReason={t('applyBar.agentdDown')} onClick={() => void model.restartBackend()}>
      {t('common:actions.restartBackgroundService')}
    </Btn>
  );
}

/** The card's name, ⓘ, state word and line; on 功能, also why it cannot be used and its tags. */
function Head({ plugin, stateOf, on, restartable, page }: { plugin: PluginId; stateOf: PluginId; on: boolean; restartable: boolean; page: boolean }) {
  const id = pluginKey(plugin);
  const b = BAND[plugin];
  const title = (state: ReactNode) => (
    <h4 className={band.bt}>
      <span id={`set-${id}-title`}>{labelOf(id)}</span>
      <InfoTip>{b.tip}</InfoTip>
      {state}
    </h4>
  );
  return page ? <CardHead stateOf={stateOf} on={on} restartable={restartable} title={title} desc={b.desc} /> : <SwitchHead plugin={plugin} restartable={restartable} title={title} desc={b.desc} />;
}

type HeadParts = { restartable: boolean; title: (state: ReactNode) => ReactNode; desc: string };

function CardHead({ stateOf, on, restartable, title, desc }: HeadParts & { stateOf: PluginId; on: boolean }) {
  const { t } = useTranslation('settings');
  const f = useFeature(stateOf);
  return (
    <>
      {title(
        <>
          <StatusTag state={TONE[f.state]} label={(stateOf === 'screen_live' || f.missing.includes('screen_live')) && f.state === 'missing_account' ? t('feature.liveKey') : t(`feature.state.${f.state}`, { n: f.missing.length })} />
          {f.state === 'restart' && restartable && <Restart />}
        </>,
      )}
      <div className={band.bw}>{desc}</div>
      {on && <Why f={f} plugin={stateOf} />}
      <Tags plugin={stateOf} />
    </>
  );
}

/** Outside 功能 (the first-run guide): the switch's name, its line and the restart mark. */
function SwitchHead({ plugin, restartable, title, desc }: HeadParts & { plugin: PluginId }) {
  const { t } = useTranslation('settings');
  const { model } = useSettings();
  const running = usePlugins()[plugin];
  const waits = model.vals[pluginKey(plugin)] === true && !running;
  return (
    <>
      {title(
        waits && (
          <>
            <span className={styles.mark} data-k="re">
              {t('marks.restart')}
            </span>
            {restartable && <Restart />}
          </>
        ),
      )}
      <div className={band.bw}>{desc}</div>
    </>
  );
}

/** A feature card (TitleNode): name, ⓘ, its state and the switch; what it does; a tag per permission, prerequisite, what it sends, cost
 *  and hot key; its rows below while on, one folded line while off. */
export function Band({ plugin, fold, open, restartable = true, also, onFlip, control, stateOf = plugin, children }: BandProps) {
  const { hl, native, model } = useSettings();
  const { t } = useTranslation('settings');
  const c = useControls();
  const page = useContext(FeatureServices) !== null;
  const cards = useContext(FeatureCards);
  const id = pluginKey(plugin);
  // Rows open once the switch is saved on, before the backend restarts into it; a switch saved off keeps them while it still runs.
  const running = usePlugins()[plugin];
  const saved = model.vals[id] === true;
  const on = open ?? (saved || running);
  const flip = (next: boolean) => {
    const write = model.set(id, next, also ? { [also]: next } : undefined);
    onFlip?.(next, write);
  };
  const ctl = control ?? c.toggle(id, labelOf(id), !native, t('bandRow.unread'), flip);
  if (cards)
    return (
      <Card plugin={plugin} on={on} fold={fold} control={ctl} head={<Head plugin={plugin} stateOf={stateOf} on={on} restartable={restartable} page={page} />}>
        {children}
      </Card>
    );
  return (
    <>
      <div
        id={`set-${id}`}
        role="group"
        aria-labelledby={`set-${id}-title`}
        className={[styles.band, band.band, hl === id && styles.hl].filter(Boolean).join(' ')}
        data-row={id}
        data-nav-target={`set-${id}`}
      >
        <div>
          <Head plugin={plugin} stateOf={stateOf} on={on} restartable={restartable} page={page} />
        </div>
        <div className={band.bctl}>{ctl}</div>
      </div>
      {on
        ? children
        : fold && (
            <div className={band.fold}>{t('bandRow.fold', { rows: fold })}</div>
          )}
    </>
  );
}

/** A plug-in's card on 功能: the band, then 「打开」 for a plug-in with a place of its own, and its rows folded under 细项 while it is
 *  on (open when a link leads to one of them), the folded line while it is off. An open 细项 takes the grid's full width. 「打开」 waits
 *  for the switch and for a prerequisite that is off. */
function Card({ plugin, on, fold, control, head, children }: { plugin: PluginId; on: boolean; fold?: string; control: ReactNode; head: ReactNode; children?: ReactNode }) {
  const { t } = useTranslation(['settings', 'common']);
  const { hl, item } = useSettings();
  const running = usePlugins();
  const id = pluginKey(plugin);
  const linked = [hl, item].find((x) => x != null && x !== id && cardOf(x) === plugin) ?? null;
  const [open, setOpen] = useState(linked != null);
  useEffect(() => {
    if (linked != null) setOpen(true);
  }, [linked]);
  const to = PLUGIN_OPEN[plugin];
  const off = pluginBlock(plugin, running)?.reason ?? null;
  const go = to && (
    <Btn size="sm" go disabled={off != null} disabledReason={off ?? undefined} onClick={() => navigate(to)}>
      {t('common:actions.open')}
    </Btn>
  );
  const rows = on && children != null && children !== false;
  const folded = !on && fold ? t('bandRow.fold', { rows: fold }) : null;
  return (
    <div
      id={`set-${id}`}
      role="group"
      aria-labelledby={`set-${id}-title`}
      className={[card.card, hl === id && styles.hl].filter(Boolean).join(' ')}
      data-row={id}
      data-nav-target={`set-${id}`}
      data-open={(rows && open) || undefined}
    >
      {/* A tour's step on the switch frames the head, not the open 细项 below it. */}
      <div className={[styles.band, band.band, card.head].join(' ')} data-guide={`set-${id}`}>
        <div>{head}</div>
        <div className={band.bctl}>{control}</div>
      </div>
      {rows ? (
        <Fold label={t('card.details')} open={open} onToggle={setOpen} right={go}>
          <FeatureCards.Provider value={false}>{children}</FeatureCards.Provider>
        </Fold>
      ) : (
        (folded || go) && (
          <div className={card.foot}>
            {folded && <span className={card.fold}>{folded}</span>}
            {go}
          </div>
        )
      )}
    </div>
  );
}
