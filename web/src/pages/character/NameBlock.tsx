import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { readVoiceBinding } from '../../bridge/agentd';
import { Btn } from '../../ui';
import { SWITCH_STAGE_LABELS, SWITCH_STAGES } from '../../features/character/tables';
import type { SwitchState } from './useSwitch';
import styles from './NameBlock.module.css';
import rows from './StateRows.module.css';

export interface VoiceBinding {
  voiceId: string;
  /** Language code as agentd sends it (`zh`). */
  language: string;
}

/** `character`'s voice from agentd's binding, read once per character while `on`; null without one or when the read fails, which the next `on` reads again. */
export function useVoiceBinding(character: string, on: boolean): VoiceBinding | null {
  const [read, setRead] = useState<{ character: string; voice: VoiceBinding | null }>();
  const have = read?.character === character;
  useEffect(() => {
    if (!on || !character || have) return;
    let live = true;
    readVoiceBinding(character).then(
      (voice) => live && setRead({ character, voice }),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [character, on, have]);
  return have ? read.voice : null;
}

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
  /** Her package's version. */
  version?: string | undefined;
  /** She is the one on the desktop. */
  active?: boolean | undefined;
  voice?: VoiceBinding | null | undefined;
  /** What she is doing in words; hidden while she is not running. */
  activity: string | null;
  offline: boolean;
}

/** A text's width in ems of the bold face: a CJK or full-width character one, a space 0.3, anything else 0.62, each with the 0.02 em letter spacing. */
const ems = (text: string) => [...text].reduce((w, c) => w + 0.02 + (/[⺀-鿿豈-﫿＀-￯]/.test(c) ? 1 : c === ' ' ? 0.3 : 0.62), 0);
/** A Latin name longer than this many characters goes on its own line under 在桌面. */
const EN_INLINE = 12;

/** 名字块（游戏 CharInfo 名字栏）：白色大名字、「在桌面」蓝标、版本号和拉丁名；下面是语音绑定和「在做」标签板。名字按长度缩到一行放下，最小一档时换行，从不截断。 */
export function NameBlock(p: NameBlockProps) {
  return (
    <div className={styles.block} data-nameplate="" data-g="root" style={{ '--nb-len': ems(p.name).toFixed(2) } as CSSProperties}>
      <span className={styles.band} aria-hidden="true" />
      <div className={styles.plate} data-g="nameplate">
        <span className={styles.names}>
          <b className={styles.name}>{p.name}</b>
          {(p.active || p.en || p.version) && (
            <span className={styles.row} data-wrap={(p.en && p.en.length > EN_INLINE) || undefined}>
              {p.active && (
                <span className={styles.desk} title="当前在桌面展示的角色">
                  <DeskGlyph />
                  当前在桌面
                </span>
              )}
              {p.active && (p.version || p.en) && <i className={styles.rule} aria-hidden="true" />}
              {p.version && (
                <span className={styles.en} data-version="">
                  v{p.version}
                </span>
              )}
              {p.version && p.en && <i className={styles.rule} aria-hidden="true" />}
              {p.en && <span className={styles.en}>{p.en}</span>}
            </span>
          )}
        </span>
      </div>
      {p.voice && (
        <div className={styles.voice} title="语音绑定">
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
            <span className={styles.tagK}>当前状态</span>
            {p.activity}
          </span>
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
export function OfflineRow({ backoff, onRestart }: { backoff: number | null; onRestart: () => void }) {
  return (
    <div className={rows.state} role="status">
      <StateRow title="角色进程未运行" {...(backoff != null ? { sub: `将在 ${backoff} 秒后重试` } : {})} />
      <div className={rows.acts}>
        <Btn variant="primary" size="sm" icon="refresh" onClick={onRestart}>
          重启角色进程
        </Btn>
      </div>
    </div>
  );
}

/** 切换中：「正在切换到 X · 输入暂停」；失败：原因、停在哪一格（卸载 / 加载资源 / 待机就绪）、重试和关闭。 */
export function SwitchRow({ sw, currentName, onRetry, onDismiss }: { sw: Exclude<SwitchState, { phase: 'idle' }>; currentName: string; onRetry: () => void; onDismiss: () => void }) {
  if (sw.phase === 'running')
    return (
      <div className={rows.state} role="status">
        <StateRow title={`正在切换至 ${sw.target.name}`} sub="输入暂停" />
      </div>
    );
  const at = sw.stage;
  return (
    <div className={rows.state} role="alert">
      <StateRow title={`未能切换至 ${sw.target.name}`} sub={`当前仍为 ${currentName} │ ■ ${sw.reason}`}>
        {at != null && (
          <span className={rows.chain}>
            {SWITCH_STAGES.map((stage, i) => (
              <span key={stage} className={rows.node} data-state={i === at ? 'broken' : i < at ? 'done' : 'unreachable'}>
                {SWITCH_STAGE_LABELS[stage]}
                {i <= at && <span className={rows.vh}>{i === at ? '，中止于此步骤' : '，已完成'}</span>}
              </span>
            ))}
          </span>
        )}
      </StateRow>
      <div className={rows.acts}>
        <Btn variant="primary" size="sm" icon="refresh" onClick={onRetry}>
          重试
        </Btn>
        <Btn size="sm" icon="close" onClick={onDismiss}>
          关闭
        </Btn>
      </div>
    </div>
  );
}
