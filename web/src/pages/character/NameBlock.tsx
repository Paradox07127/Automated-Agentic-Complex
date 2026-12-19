import { type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { readCharacterProfile, readVoiceBinding, type ProfileField } from '../../bridge/agentd';
import { ErrorNotice } from '../../features/error';
import { Btn, Fold, KV } from '../../ui';
import { PanelHead } from '../../ui/game';
import { DeskTag } from './DeskTag';
import { sizeText } from './Manage';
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
  /** Opens 设定; absent draws no 设定 key. */
  onPersona?: (() => void) | undefined;
}

/** A text's width in ems of the bold face: a CJK or full-width character one, a space 0.3, anything else 0.62, each with the 0.02 em letter spacing. */
const ems = (text: string) => [...text].reduce((w, c) => w + 0.02 + (/[⺀-鿿豈-﫿＀-￯]/.test(c) ? 1 : c === ' ' ? 0.3 : 0.62), 0);
/** A profile value longer than this many characters gives up its room to the others and ends in an ellipsis. */
const LONG_VALUE = 4;
/** A Latin name longer than this many characters goes on its own line under 在桌面. */
const EN_INLINE = 12;

/** 名字块（游戏 CharInfo 名字栏）：深色大名字、「在桌面」签和拉丁名，「在做」标签板；下面两块带面板头的块：「这个角色包」（外观、声线、版本、占用）和「人事档案」（档案格一格一项，档案全文默认收起），最后是「设定」。名字按长度缩到一行放下，最小一档时换行，从不截断。 */
export function NameBlock(p: NameBlockProps) {
  const { t } = useTranslation(['character', 'common']);
  const f = p.facts;
  const items = chips(p.name, f?.profile?.fields ?? []);
  const lines = [
    ...(f?.look ? [{ key: t('common:nav.appearance'), value: f.look }] : []),
    ...(p.voice
      ? [
          {
            key: t('common:nav.voiceStyle'),
            value: (
              <span className={styles.voice} title={`${p.voice.voiceId} │ ${p.voice.language.toUpperCase()}`}>
                <span className={styles.vid}>{p.voice.voiceId}</span>
                <span className={styles.lang}>{p.voice.language.toUpperCase()}</span>
              </span>
            ),
          },
        ]
      : []),
    ...(f?.version ? [{ key: t('name.version'), value: f.version }] : []),
    ...(f?.bytes !== undefined ? [{ key: t('name.size'), value: sizeText(f.bytes) }] : []),
  ];
  const records = f?.profile?.records ?? [];
  return (
    <div className={styles.block} data-nameplate="" data-g="root" style={{ '--nb-len': ems(p.name).toFixed(2) } as CSSProperties}>
      <div className={styles.plate} data-g="nameplate">
        <span className={styles.names}>
          <b className={styles.name}>{p.name}</b>
          {(p.active || p.en) && (
            <span className={styles.row} data-wrap={(p.en && p.en.length > EN_INLINE) || undefined}>
              {p.active && <DeskTag />}
              {p.active && p.en && <i className={styles.rule} aria-hidden="true" />}
              {p.en && <span className={styles.en}>{p.en}</span>}
            </span>
          )}
        </span>
      </div>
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
        <section className={styles.sec} aria-label={t('name.pack')}>
          <div data-theme="dark">
            <PanelHead title={t('name.pack')} />
          </div>
          <KV items={lines} />
        </section>
      )}
      {(items.length > 0 || records.length > 0) && (
        <section className={`${styles.sec} ${styles.records}`} aria-label={t('name.records')}>
          <div data-theme="dark">
            <PanelHead title={t('name.records')} />
          </div>
          {items.length > 0 && (
            <ul className={styles.chips} aria-label={t('name.profile')}>
              {items.map((c) => (
                <li key={c.label} data-long={c.value.length > LONG_VALUE || undefined}>
                  <span className={styles.k} title={t(`profile.${PROFILE_KEYS[c.label]}`)}>
                    {t(`profile.${PROFILE_KEYS[c.label]}`)}
                  </span>
                  <b className={styles.v} title={c.value}>
                    {c.value}
                  </b>
                </li>
              ))}
            </ul>
          )}
          {records.length > 0 && (
            <Fold label={t('name.recordsText')}>
              <div className={styles.recBody}>
                {records.map((r, i) => (
                  <p key={i}>{r}</p>
                ))}
              </div>
            </Fold>
          )}
        </section>
      )}
      {p.onPersona && (
        <div className={styles.persona}>
          <Btn variant="ghost" size="sm" go onClick={p.onPersona}>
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
