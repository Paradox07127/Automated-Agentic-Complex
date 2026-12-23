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
  /** Language code as agentd sends it (`zh`). */
  language: string;
}

/** One item of her package's official profile, its value as the package has it; null where the package has none. */
interface ProfileField {
  key: string;
  label: string;
  value: string | null;
}

/** Her package's official profile items and personnel records; both empty for a package without game data. */
export interface PackageProfile {
  fields: ProfileField[];
  records: string[];
}

/** Objective facts of her package under the name; an absent one draws nothing. */
export interface NameFacts {
  /** The name of the appearance she wears. */
  look?: string | undefined;
  version?: string | undefined;
  bytes?: number | undefined;
  profile?: PackageProfile | null | undefined;
}

/** What the ··· of 这个角色包 does with her package; an absent one is not in the menu. */
export interface PackActions {
  onExport?: (() => void) | undefined;
  onRemove?: (() => void) | undefined;
  /** Hides her from the desktop; absent while she is not shown there. */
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
  /** She is the one on the desktop. */
  active?: boolean | undefined;
  voice?: VoiceBinding | null | undefined;
  /** What she is doing in words; hidden while she is not running. */
  activity: string | null;
  offline: boolean;
  facts?: NameFacts | undefined;
  /** Opens 设定; absent draws no 设定 key. */
  onPersona?: (() => void) | undefined;
  /** The ··· of 这个角色包; absent draws none. */
  pack?: PackActions | undefined;
}

/** 名字块（游戏 CharInfo 名字栏）：图标、名字和拉丁代号一行；「在桌面」「在做」两枚胶囊签（同全部角色）；「这个角色包」细条（··· 是导出、卸载、角色管理）下两列键值；「人事档案」细条下一行档案格；最后是「设定」。 */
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

/** 深色状态行：左格橙边和警示图标；名字块下，只在出错或切换时出现。 */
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

/** 角色未运行：退避秒数和「重启角色」。 */
export function OfflineRow({ backoff, hidden, onRestart }: { backoff: number | null; hidden: boolean; onRestart: () => void }) {
  const { t } = useTranslation('character');
  return (
    <div className={rows.state} role="status">
      <StateRow title={t(hidden ? 'name.hidden' : 'commit.offline')} {...(backoff != null && !hidden ? { sub: t('name.retryIn', { seconds: backoff }) } : {})} />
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

/** What the row of a package that does not load offers; an absent action draws no key. */
export interface UnloadableActions {
  failure: Failure;
  onReimport?: (() => void) | undefined;
  onSwitchAway?: (() => void) | undefined;
  /** Why both wait (a switch, an import); null while they can run. */
  busy: string | null;
}

/** 角色包载不进：原因（原文在详情里）、「重新导入」（先说要换一个文件）、「换回别的角色」。 */
export function UnloadableRow({ title, failure, onReimport, onSwitchAway, busy }: UnloadableActions & { title: string }) {
  const { t } = useTranslation('character');
  // The same file is judged the same package and skipped.
  const reimport = onReimport && (() => {
    toast(t('name.reimportHint'), { severity: 'warning' });
    onReimport();
  });
  return (
    <div className={rows.state} role="alert">
      <StateRow title={title}>
        <ErrorNotice inline failure={failure} component="renderer" />
      </StateRow>
      {(reimport || onSwitchAway) && (
        <div className={rows.acts}>
          {reimport && (
            <Btn variant="primary" size="sm" disabled={busy != null} disabledReason={busy ?? undefined} onClick={reimport}>
              {t('manage.reimport')}
            </Btn>
          )}
          {onSwitchAway && (
            <Btn size="sm" disabled={busy != null} disabledReason={busy ?? undefined} onClick={onSwitchAway}>
              {t('name.switchAway')}
            </Btn>
          )}
        </div>
      )}
    </div>
  );
}

/** 切换中：「正在切换到 X · 输入暂停」；失败：原因、停在哪一格（卸载 / 加载资源 / 待机就绪）、重试和关闭。 */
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
