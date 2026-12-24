import { useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CharacterEntry } from '../../bridge';
import { NodeChain, type ChainNode } from '../../charts';
import errors from '../../../../protocol/errors/errors.json';
import type { Failure } from '../../domain/errorText';
import { ErrorNotice } from '../../features/error';
import { toast } from '../../shell/toast';
import { Btn, KV, Menu, Pill, type MenuItem } from '../../ui';
import { FactName, LoadBar, PanelHead } from '../../ui/game';
import { useExitFade } from '../../ui/overlay';
import { sizeText, voiceLanguage } from './labels';
import { CODE_NAME, PROFILE_CHIPS, PROFILE_KEYS } from './profileLabels';
import { SWITCH_STAGE_LABELS, SWITCH_STAGES } from './switchStages';
import { FixActions, NOTICE_OFFERS } from '../../features/fix';
import type { SwitchState } from './useSwitch';
import styles from './NameBlock.module.css';
import stage from './Stage.module.css';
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
  undo?: { label: string; run: () => void } | undefined;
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
    ...(f?.version ? [{ key: t('name.version'), value: f.version }] : []),
    ...(f?.bytes !== undefined ? [{ key: t('name.size'), value: sizeText(f.bytes) }] : []),
  ];
  const pack = p.pack;
  const menu: MenuItem[] = pack
    ? [
        ...(pack.onHide ? [{ kind: 'item' as const, label: t('name.hide'), onSelect: pack.onHide }] : []),
        ...(pack.onExport ? [{ kind: 'item' as const, label: t('manage.export'), disabled: pack.busy != null, reason: pack.busy ?? undefined, onSelect: pack.onExport }] : []),
        ...(pack.undo ? [{ kind: 'item' as const, label: pack.undo.label, disabled: pack.busy != null, reason: pack.busy ?? undefined, onSelect: pack.undo.run }] : []),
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
          <PanelHead look="bar" title={t('name.pack')} right={pack && <Menu look="dots" align="right" label={t('name.packMenu')} items={menu} />} />
          <KV look="cells" items={lines} />
        </section>
      )}
      {items.length > 0 && (
        <section className={styles.sec} aria-label={t('name.records')}>
          <PanelHead look="bar" title={t('name.records')} />
          <KV look="cells" items={items.map((c) => ({ key: t(`profile.${PROFILE_KEYS[c.label]}`), value: c.value }))} />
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

/** `failure`: why her process stopped; it goes unsaid while she is hidden. */
export function OfflineRow({ backoff, hidden, failure, onRestart }: { backoff: number | null; hidden: boolean; failure: Failure | null; onRestart: () => void }) {
  const { t } = useTranslation('character');
  return (
    <div className={rows.state} role="status">
      <StateRow title={t(hidden ? 'name.hidden' : 'commit.offline')} sub={backoff != null && !hidden ? t('name.retryIn', { seconds: backoff }) : undefined}>
        {failure && !hidden && <ErrorNotice failure={failure} component="renderer" />}
      </StateRow>
      <div className={rows.acts}>
        <Btn variant="primary" size="sm" onClick={onRestart}>
          {t(hidden ? 'name.show' : 'name.restart')}
        </Btn>
      </div>
    </div>
  );
}

const PACKAGE_CODES: ReadonlySet<string> = new Set(errors.errors.filter((e) => 'package' in e).map((e) => e.code));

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
        <ErrorNotice failure={failure} component="renderer" />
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

interface SwitchStatusProps {
  sw: Exclude<SwitchState, { phase: 'idle' }>;
  currentName: string;
  /** Over the stage of a detail page; else the row under the name block. */
  onStage?: boolean;
  onRetry: () => void;
  onDismiss: () => void;
}

/** A running or failed switch. The shell reports a stage only when it fails, so a running one shows no progress. */
export function SwitchStatus({ sw, currentName, onStage, onRetry, onDismiss }: SwitchStatusProps) {
  const { t } = useTranslation(['character', 'common']);
  const veil = useRef<HTMLDivElement>(null);
  useExitFade(veil);
  const failed = sw.phase === 'failed' ? sw : null;
  const at = failed?.stage ?? null;
  const title = t(failed ? 'name.switchFailed' : 'name.switching', { name: sw.target.name });
  const sub = !failed ? t('name.inputPaused') : currentName ? t('name.still', { name: currentName }) : undefined;
  const nodes: ChainNode[] = at == null ? [] : SWITCH_STAGES.map((id, i) => ({
    label: SWITCH_STAGE_LABELS[id],
    state: i === at ? 'broken' : i < at ? 'done' : 'unreachable',
    sub: i === at ? t('name.stoppedHere') : i < at ? t('name.stepDone') : '',
  }));
  const notice = failed && (
    <>
      <ErrorNotice onDark={onStage} failure={failed.failure} component={failed.component} />
      <FixActions code={failed.failure.code} omit={NOTICE_OFFERS} />
    </>
  );
  const retry = (
    <Btn variant={onStage ? 'secondary' : 'primary'} size="sm" onClick={onRetry}>
      {t('common:actions.retry')}
    </Btn>
  );
  const close = (
    <Btn variant={onStage ? 'ghost' : undefined} size="sm" onClick={onDismiss}>
      {t('common:actions.close')}
    </Btn>
  );
  const role = failed ? 'alert' : 'status';
  if (onStage)
    return (
      <div ref={veil} className={stage.ovl} data-theme="dark" role={role}>
        <b>{title}</b>
        <span className={stage.cap}>{sub}</span>
        {!failed && <LoadBar fraction={0} indeterminate tone="dark" bare />}
        {nodes.length > 0 && (
          <div className={stage.chain}>
            <NodeChain label={t('heads.switchTo', { name: sw.target.name })} nodes={nodes} />
          </div>
        )}
        {failed && (
          <>
            <div className={stage.ovlNotice}>{notice}</div>
            <div className={stage.ovlRow}>
              {close}
              {retry}
            </div>
          </>
        )}
      </div>
    );
  return (
    <div className={rows.state} role={role}>
      <StateRow title={title} sub={sub}>
        {notice}
        {nodes.length > 0 && (
          <span className={rows.chain}>
            {nodes.map((n) => (
              <span key={n.label} className={rows.node} data-state={n.state}>
                {n.label}
                {n.sub && <span className={rows.vh}> {n.sub}</span>}
              </span>
            ))}
          </span>
        )}
      </StateRow>
      {failed && (
        <div className={rows.acts}>
          {retry}
          {close}
        </div>
      )}
    </div>
  );
}
