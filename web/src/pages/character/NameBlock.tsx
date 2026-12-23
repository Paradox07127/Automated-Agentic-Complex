import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CharacterEntry } from '../../bridge';
import type { Failure } from '../../domain/errorText';
import { ErrorNotice } from '../../features/error';
import { toast } from '../../shell/toast';
import { Btn, Pill, type MenuItem } from '../../ui';
import { FactCells, FactName, FactPairs, MoreMenu, PanelHead } from '../../ui/game';
import { sizeText, voiceLanguage } from './labels';
import { CODE_NAME, PROFILE_CHIPS, PROFILE_KEYS } from './profileLabels';
import { SWITCH_STAGE_LABELS, SWITCH_STAGES } from './switchStages';
import { FixActions, NOTICE_OFFERS } from '../../features/fix';
import type { SwitchState } from './useSwitch';
import styles from './NameBlock.module.css';
import rows from './StateRows.module.css';

export interface VoiceBinding {
  voiceId: string;
  language: string;
}

interface ProfileField {
  key: string;
  label: string;
  value: string | null;
}

export interface PackageProfile {
  fields: ProfileField[];
  records: string[];
}

export interface NameFacts {
  look?: string | undefined;
  version?: string | undefined;
  bytes?: number | undefined;
  profile?: PackageProfile | null | undefined;
}

export interface PackActions {
  onExport?: (() => void) | undefined;
  onRemove?: (() => void) | undefined;
  onHide?: (() => void) | undefined;
  onManage: () => void;
  /** Why export and uninstall wait (a switch, an import, the roster read again); null while they can run. */
  busy: string | null;
}

const cells = (name: string, fields: ProfileField[]) =>
  PROFILE_CHIPS.flatMap((label) => {
    const f = fields.find((x) => x.label === label);
    return f?.value && !(label === CODE_NAME && f.value === name) ? [{ label, value: f.value }] : [];
  });

interface NameBlockProps {
  name: string;
  en?: string | undefined;
  active?: boolean | undefined;
  voice?: VoiceBinding | null | undefined;
  activity: string | null;
  offline: boolean;
  facts?: NameFacts | undefined;
  onPersona?: (() => void) | undefined;
  pack?: PackActions | undefined;
}

export function NameBlock(p: NameBlockProps) {
  const { t } = useTranslation(['character', 'common']);
  const f = p.facts;
  const items = cells(p.name, f?.profile?.fields ?? []);
  const tags = [
    ...(p.active ? [{ label: t('manage.tag.desk'), title: t('name.deskTitle') }] : []),
    ...(!p.offline && p.activity ? [{ label: p.activity, title: p.activity }] : []),
  ];
  const lines = [
    ...(f?.look ? [{ key: t('common:nav.appearance'), value: f.look }] : []),
    ...(p.voice ? [{ key: t('name.voice'), value: t('name.voiceLine', { lang: voiceLanguage(p.voice.language), voice: p.voice.voiceId }) }] : []),
    ...(f?.version ? [{ key: t('name.version'), value: f.version, num: true }] : []),
    ...(f?.bytes !== undefined ? [{ key: t('name.size'), value: sizeText(f.bytes), num: true }] : []),
  ];
  const pack = p.pack;
  const menu: MenuItem[] = pack
    ? [
        ...(pack.onHide ? [{ kind: 'item' as const, label: t('name.hide'), onSelect: pack.onHide }] : []),
        ...(pack.onExport ? [{ kind: 'item' as const, label: t('manage.export'), disabled: pack.busy != null, reason: pack.busy ?? undefined, onSelect: pack.onExport }] : []),
        ...(pack.onRemove ? [{ kind: 'item' as const, label: t('manage.remove'), danger: true, disabled: pack.busy != null, reason: pack.busy ?? undefined, onSelect: pack.onRemove }] : []),
        { kind: 'item', label: t('keys.manage'), onSelect: pack.onManage },
      ]
    : [];
  return (
    <div className={styles.block} data-nameplate="" data-g="root">
      <div data-g="nameplate">
        <FactName name={p.name} code={p.en} />
      </div>
      {tags.length > 0 && (
        <div className={styles.tags} data-g="tags">
          {tags.map((x) => (
            <Pill key={x.label} tone="neutral" title={x.title}>
              {x.label}
            </Pill>
          ))}
        </div>
      )}
      {lines.length > 0 && (
        <section className={styles.sec} aria-label={t('name.pack')}>
          <PanelHead look="bar" title={t('name.pack')} right={pack && <MoreMenu label={t('name.packMenu')} items={menu} />} />
          <FactPairs items={lines} />
        </section>
      )}
      {items.length > 0 && (
        <section className={styles.sec} aria-label={t('name.records')}>
          <PanelHead look="bar" title={t('name.records')} />
          <FactCells items={items.map((c) => ({ label: t(`profile.${PROFILE_KEYS[c.label]}`), value: c.value }))} />
        </section>
      )}
      {p.onPersona && (
        <div className={styles.persona}>
          <Btn variant="ghost" size="sm" tail="chev" onClick={p.onPersona}>
            {t('persona.title')}
          </Btn>
        </div>
      )}
    </div>
  );
}

function StateRow({ title, sub, children }: { title: string; sub?: ReactNode; children?: ReactNode }) {
  return (
    <div className={rows.srow}>
      <span className={rows.lead} aria-hidden="true">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2.2" focusable="false">
          <path d="M12 3l10 18H2zM12 10v5M12 17v2" />
        </svg>
      </span>
      <span className={rows.main}>
        <b className={rows.t}>{title}</b>
        {sub != null && <span className={rows.s}>{sub}</span>}
        {children}
      </span>
    </div>
  );
}

export function OfflineRow({ backoff, hidden, onRestart }: { backoff: number | null; hidden: boolean; onRestart: () => void }) {
  const { t } = useTranslation('character');
  return (
    <div className={rows.state} role="status">
      <StateRow title={t(hidden ? 'name.hidden' : 'commit.offline')} sub={backoff != null && !hidden ? t('name.retryIn', { seconds: backoff }) : undefined} />
      <div className={rows.acts}>
        <Btn variant="primary" size="sm" onClick={onRestart}>
          {t(hidden ? 'name.show' : 'name.restart')}
        </Btn>
      </div>
    </div>
  );
}

/** The renderer's codes for a package it does not load (protocol/errors/errors.json): a restart loads it no better. */
const PACKAGE_CODES: ReadonlySet<string> = new Set(['load_failed', 'pack_rejected', 'pack_frame_missing', 'pack_clip_missing', 'expression_mapping_unadaptable']);

/** Why her package does not load: the avatar process's cause when it is one of those, else the shell's mark on her; null for neither. */
export const unloadable = (cause: Failure | null, her: CharacterEntry | undefined): Failure | null =>
  cause && PACKAGE_CODES.has(cause.code) ? cause : (her?.loadFailure ?? null);

export interface UnloadableActions {
  failure: Failure;
  onReimport: () => void;
  onSwitchAway?: (() => void) | undefined;
  /** Why both wait (a switch, an import); null while they can run. */
  busy: string | null;
}

export function UnloadableRow({ title, failure, onReimport, onSwitchAway, busy }: UnloadableActions & { title: string }) {
  const { t } = useTranslation('character');
  // The same file is judged the same package and skipped.
  const reimport = () => {
    toast(t('name.reimportHint'), { severity: 'warning' });
    onReimport();
  };
  return (
    <div className={rows.state} role="alert">
      <StateRow title={title}>
        <ErrorNotice inline failure={failure} component="renderer" />
      </StateRow>
      <div className={rows.acts}>
        <Btn variant="primary" size="sm" disabled={busy != null} disabledReason={busy ?? undefined} onClick={reimport}>
          {t('manage.reimport')}
        </Btn>
        {onSwitchAway && (
          <Btn size="sm" disabled={busy != null} disabledReason={busy ?? undefined} onClick={onSwitchAway}>
            {t('name.switchAway')}
          </Btn>
        )}
      </div>
    </div>
  );
}

export function SwitchRow({ sw, currentName, onRetry, onDismiss }: { sw: Exclude<SwitchState, { phase: 'idle' }>; currentName: string; onRetry: () => void; onDismiss: () => void }) {
  const { t } = useTranslation(['character', 'common']);
  if (sw.phase === 'running')
    return (
      <div className={rows.state} role="status">
        <StateRow title={t('name.switching', { name: sw.target.name })} sub={t('name.inputPaused')} />
      </div>
    );
  const at = sw.stage;
  const sub = currentName ? (sw.failure ? t('name.still', { name: currentName }) : t('name.stillWhy', { name: currentName, reason: sw.reason }))
    : sw.failure ? undefined : sw.reason;
  return (
    <div className={rows.state} role="alert">
      <StateRow title={t('name.switchFailed', { name: sw.target.name })} sub={sub}>
        {sw.failure && <ErrorNotice inline failure={sw.failure} component={sw.component} />}
        {sw.failure && <FixActions code={sw.failure.code} omit={NOTICE_OFFERS} />}
        {at != null && (
          <span className={rows.chain}>
            {SWITCH_STAGES.map((stage, i) => (
              <span key={stage} className={rows.node} data-state={i === at ? 'broken' : i < at ? 'done' : 'unreachable'}>
                {SWITCH_STAGE_LABELS[stage]}
                {i <= at && <span className={rows.vh}>{i === at ? t('name.stoppedHere') : t('name.stepDone')}</span>}
              </span>
            ))}
          </span>
        )}
      </StateRow>
      <div className={rows.acts}>
        <Btn variant="primary" size="sm" onClick={onRetry}>
          {t('common:actions.retry')}
        </Btn>
        <Btn size="sm" onClick={onDismiss}>
          {t('common:actions.close')}
        </Btn>
      </div>
    </div>
  );
}
