import { useId, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { readCharacterProfile, readVoiceBinding, type ProfileField } from '../../bridge/agentd';
import { Btn, ErrorNotice, SecHead } from '../../ui';
import { sizeText } from './Manage';
import { CODE_NAME, PROFILE_CHIPS, PROFILE_KEYS } from './profileLabels';
import { SWITCH_STAGE_LABELS, SWITCH_STAGES } from '../../features/character/tables';
import { FixActions, NOTICE_OFFERS } from '../../features/fix';
import type { SwitchState } from './useSwitch';
import styles from './NameBlock.module.css';
import rows from './StateRows.module.css';

export interface VoiceBinding {
  voiceId: string;
  /** Language code as agentd sends it (`zh`). */
  language: string;
}

/** `character`'s voice from agentd's binding, read while `on`; null without one or while the read fails, which a read of her data or agentd's return reads again. */
export function useVoiceBinding(character: string, on: boolean): VoiceBinding | null {
  // The 声线 pane's key: its import and save read it again.
  const q = useQuery({ queryKey: ['character', 'voice', character, 'binding'], queryFn: () => readVoiceBinding(character), enabled: on && character !== '' });
  return q.data ?? null;
}

export interface PackageProfile {
  fields: ProfileField[];
  records: string[];
}

/** `character`'s official profile from her package, read while `on`; null until it arrives or while the read fails, which a read of her data or agentd's return reads again. */
export function useCharacterProfile(character: string, on: boolean): PackageProfile | null {
  const q = useQuery({ queryKey: ['character', 'profile', character], queryFn: () => readCharacterProfile(character), enabled: on && character !== '' });
  return q.data ?? null;
}

/** Objective facts of her package under the name; an absent one draws nothing. */
export interface NameFacts {
  /** The name of the appearance she wears. */
  look?: string | undefined;
  version?: string | undefined;
  bytes?: number | undefined;
  profile?: PackageProfile | null | undefined;
}

const chips = (name: string, fields: ProfileField[]) =>
  PROFILE_CHIPS.flatMap((label) => {
    const f = fields.find((x) => x.label === label);
    return f?.value && !(label === CODE_NAME && f.value === name) ? [{ label, value: f.value }] : [];
  });

/** The desktop monitor on the 在桌面 marks. */
export function DeskGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true" focusable="false">
      <path d="M3 4h18v12H3zM8 21h8M12 16v5" />
    </svg>
  );
}

export interface NameBlockProps {
  name: string;
  en?: string | undefined;
  /** She is the one on the desktop. */
  active?: boolean | undefined;
  voice?: VoiceBinding | null | undefined;
  /** What she is doing in words; hidden while she is not running. */
  activity: string | null;
  offline: boolean;
  facts?: NameFacts | undefined;
}

/** A text's width in ems of the bold face: a CJK or full-width character one, a space 0.3, anything else 0.62, each with the 0.02 em letter spacing. */
const ems = (text: string) => [...text].reduce((w, c) => w + 0.02 + (/[⺀-鿿豈-﫿＀-￯]/.test(c) ? 1 : c === ' ' ? 0.3 : 0.62), 0);
/** A Latin name longer than this many characters goes on its own line under 在桌面. */
const EN_INLINE = 12;

/** 名字块（游戏 CharInfo 名字栏）：白色大名字、「在桌面」蓝标和拉丁名；下面是档案条、语音绑定、「在做」标签板、外观 / 版本 / 占用和默认收起的人事档案。名字按长度缩到一行放下，最小一档时换行，从不截断。 */
export function NameBlock(p: NameBlockProps) {
  const { t } = useTranslation(['character', 'common']);
  const f = p.facts;
  const items = chips(p.name, f?.profile?.fields ?? []);
  const lines = [
    ...(f?.look ? [{ label: t('common:nav.appearance'), value: f.look }] : []),
    ...(f?.version ? [{ label: t('name.version'), value: f.version }] : []),
    ...(f?.bytes !== undefined ? [{ label: t('name.size'), value: sizeText(f.bytes) }] : []),
  ];
  const records = f?.profile?.records ?? [];
  return (
    <div className={styles.block} data-nameplate="" data-g="root" style={{ '--nb-len': ems(p.name).toFixed(2) } as CSSProperties}>
      <span className={styles.band} aria-hidden="true" />
      <div className={styles.plate} data-g="nameplate">
        <span className={styles.names}>
          <b className={styles.name}>{p.name}</b>
          {(p.active || p.en) && (
            <span className={styles.row} data-wrap={(p.en && p.en.length > EN_INLINE) || undefined}>
              {p.active && (
                <span className={styles.desk} title={t('name.deskTitle')}>
                  <DeskGlyph />
                  {t('name.desk')}
                </span>
              )}
              {p.active && p.en && <i className={styles.rule} aria-hidden="true" />}
              {p.en && <span className={styles.en}>{p.en}</span>}
            </span>
          )}
        </span>
      </div>
      {items.length > 0 && (
        <ul className={styles.chips} aria-label={t('name.profile')}>
          {items.map((c) => (
            <li key={c.label} className={styles.chip}>
              <span className={styles.k}>{t(`profile.${PROFILE_KEYS[c.label]}`)}</span>
              {c.value}
            </li>
          ))}
        </ul>
      )}
      {p.voice && (
        <div className={styles.voice} title={t('name.voice')}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true" focusable="false">
            <path d="M9 3h6v10H9zM5 11c0 4 3 7 7 7s7-3 7-7M12 18v3" />
          </svg>
          <span className={styles.vid}>{p.voice.voiceId}</span>
          <span className={styles.lang}>{p.voice.language.toUpperCase()}</span>
        </div>
      )}
      {!p.offline && p.activity && (
        <div className={styles.tags} data-g="tags">
          <span className={styles.tag}>
            <span className={styles.tagK}>{t('name.status')}</span>
            <span className={styles.tagV} title={p.activity}>
              {p.activity}
            </span>
          </span>
        </div>
      )}
      {lines.length > 0 && (
        <dl className={styles.facts}>
          {lines.map((l) => (
            <div key={l.label} className={styles.fact}>
              <dt className={styles.k}>{l.label}</dt>
              <dd>{l.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {records.length > 0 && <Records records={records} />}
    </div>
  );
}

/** 人事档案：分组标题当开合键，默认收起；打开后各段在左栏里自己滚动。 */
function Records({ records }: { records: string[] }) {
  const { t } = useTranslation('character');
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const chev = (
    <svg className={styles.chev} width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <path d="M3 1.5 7 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
  return (
    <section className={styles.records} data-open={open || undefined} aria-label={t('name.records')}>
      <SecHead
        title={t('name.records')}
        fold={{
          open,
          bodyId,
          chev,
          onToggle: () => setOpen(!open),
          onKeyDown: (e) => {
            const next = e.key === 'ArrowRight' ? true : e.key === 'ArrowLeft' ? false : null;
            if (next == null) return;
            e.preventDefault();
            setOpen(next);
          },
        }}
      />
      {open && (
        <div id={bodyId} className={styles.recBody}>
          {records.map((r, i) => (
            <p key={i}>{r}</p>
          ))}
        </div>
      )}
    </section>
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
        <Btn variant="primary" size="sm" icon={hidden ? 'eye' : 'refresh'} onClick={onRestart}>
          {t(hidden ? 'name.show' : 'name.restart')}
        </Btn>
      </div>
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
        <Btn variant="primary" size="sm" icon="refresh" onClick={onRetry}>
          {t('common:actions.retry')}
        </Btn>
        <Btn size="sm" icon="close" onClick={onDismiss}>
          {t('common:actions.close')}
        </Btn>
      </div>
    </div>
  );
}
