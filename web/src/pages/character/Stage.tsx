import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { NodeChain, type ChainNode } from '../../charts';
import { SWITCH_STAGE_LABELS, SWITCH_STAGES } from './switchStages';
import { FixActions, NOTICE_OFFERS } from '../../features/fix';
import { ErrorNotice } from '../../features/error';
import { Btn, IconBtn } from '../../ui';
import { useExitFade } from '../../ui/overlay';
import { Diamond, LoadBar, PowerState } from '../../ui/game';
import { NameBlock, OfflineRow, SwitchRow, UnloadableRow, type NameFacts, type PackActions, type UnloadableActions, type VoiceBinding } from './NameBlock';
import { useInspect } from './useInspect';
import { useLivePreview } from '../../features/character/usePreview';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { ViewCube } from '../../features/character/ViewCube';
import { useDevMode } from '../../shell/devMode';
import type { SwitchState } from './useSwitch';
import styles from './Stage.module.css';

/** One line for the slot under a detail stage; `warn` is a reason the desktop preview cannot run. */
export interface StageStatus {
  text: ReactNode;
  tone?: 'warn';
}

export interface StageProps {
  /** Empty draws no name block. */
  name: string;
  /** Latin name under the name. */
  en?: string | undefined;
  /** She is the one on the desktop: the 在桌面 mark on the name block. */
  active?: boolean | undefined;
  /** Her voice binding under the name; absent or null draws no voice line. */
  voice?: VoiceBinding | null | undefined;
  /** 总览: her outfit, package version and size, and her package's profile under the name. */
  facts?: NameFacts | undefined;
  /** Opens 设定; absent draws no 设定 key. */
  onPersona?: (() => void) | undefined;
  /** The ··· of 这个角色包 on 总览; absent draws none. */
  pack?: PackActions | undefined;
  /** Where the stage stands: right of the name on 总览, left of the panel on a detail page, beside the 拍照 panel. */
  mode: StageMode;
  activity: string | null;
  offline: boolean;
  /** supervisor.state backoff seconds. */
  backoff: number | null;
  /** She is hidden: onRestart shows her. */
  hidden?: boolean;
  onRestart: () => void;
  /** 总览: her package does not load, so its row offers these in place of a restart that would fail again. */
  unloadable?: UnloadableActions | null | undefined;
  /** 角色管理 is open over the left column: its list shows the offline row. */
  manage?: boolean;
  sw: SwitchState;
  /** A switch is running, this page's or one from the tray or menu bar. */
  switching?: boolean;
  currentName: string;
  onRetry: () => void;
  onDismiss: () => void;
  /** Detail pages: the page's line for the slot under the stage; a `warn` line goes before the live preview's failure, any other after it. */
  status?: StageStatus | null | undefined;
  /** Detail pages: the page's action bar stands under the slot, so the stage ends above both. */
  deck?: boolean;
  /** Character id for the shell's live preview, which takes the art's place while it loads and draws; absent keeps the art. */
  characterId?: string;
  /** Action the user picked to preview live; absent plays the idle. */
  previewAction?: string | undefined;
  previewAppearance?: string | undefined;
  previewRequest?: number | undefined;
  /** The previewed action starts over at its end (播放方式 循环); absent plays it once. */
  loop?: boolean;
  /** 只看模型: no cube and no 镜头回正; turning it on brings the view back to the front. */
  bare?: boolean;
}

export type StageMode = 'overview' | 'detail';

/** 目录读到之前的空舞台：同样的画框和影子。 */
export function StageSkel() {
  return (
    <div className={styles.frame} data-mode="overview">
      <div className={styles.stage} data-stage="" aria-busy="true" />
    </div>
  );
}

/** The live preview stage on the training room floor. On 总览 the name block and the state rows (not running, a switch) stand beside it; on a detail page one status line stands in the slot under it, outside the rect the live preview covers. */
export function Stage(p: StageProps) {
  const { t } = useTranslation('character');
  const dev = useDevMode();
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [grip, setGrip] = useState<HTMLDivElement | null>(null);
  const blocked = p.offline || p.sw.phase !== 'idle' || p.switching === true;
  const preview = useLivePreview(p.characterId ? el : null, {
    character: p.characterId ?? '',
    action: p.previewAction,
    appearance: p.previewAppearance,
    request: p.previewRequest,
    loop: p.loop,
    blocked,
  });
  // A show refused before her renderer said hello is asked again once it has.
  const shown = useRuntimeSnapshot()[0]?.character.shown ?? null;
  useEffect(() => {
    if (shown !== null && preview.phase === 'failed' && preview.failure.code === 'not_connected') preview.retry();
  }, [shown]);
  const inspect = useInspect(p.characterId ? grip : null, el, p.characterId ?? '');
  const reset = inspect.reset;
  useEffect(() => {
    if (p.bare) reset();
  }, [p.bare]);
  const load = useHeldLoad(preview.progress, preview.phase === 'failed');
  const mode = p.mode;
  const overview = mode === 'overview';
  const previewFailed = preview.phase === 'failed' && <ErrorNotice inline failure={preview.failure} component="preview" onRetry={preview.retry} />;
  const previewNote = previewFailed && (
    <div className={styles.ovlRow} role="status">
      {previewFailed}
      <FixActions code={preview.failure.code} omit={NOTICE_OFFERS} />
    </div>
  );
  const warn = p.status?.tone === 'warn' ? p.status : null;
  const line: StageStatus | null =
    warn ??
    (preview.phase === 'failed'
      ? {
          // One line under the stage: the table's reason and step, its retry beside them; the full notice is the overview's.
          text: (
            <>
              {preview.message}
              <Btn size="xs" icon="refresh" onClick={preview.retry}>
                {t('stage.retryPreview')}
              </Btn>
            </>
          ),
          tone: 'warn',
        }
      : (p.status ?? null));
  return (
    <div className={styles.frame} data-stage="" data-mode={mode} data-deck={(mode === 'detail' && p.deck) || undefined}>
      {/* Under every part of the scene: the drag, wheel and pinch on her go to the inspection camera. */}
      {p.characterId && <div ref={setGrip} className={styles.grip} data-inspect="" />}
      <div ref={setEl} className={styles.stage} data-off={p.offline || undefined} data-preview-stage="" data-live={preview.phase === 'live' || undefined}>
        {load && (
          <div className={styles.load}>
            <LoadBar fraction={load.fraction} name={p.name} onDone={load.onDone} />
          </div>
        )}
        {!overview && p.offline && (
          <div className={styles.power}>
            <PowerState
              state="unlinked"
              mode="page"
              title={t('stage.desk')}
              reason={p.hidden ? t('stage.hiddenPaused') : p.backoff != null ? t('stage.offlineRetry', { seconds: p.backoff }) : t('stage.offlinePaused')}
              action={{ label: t(p.hidden ? 'name.show' : 'name.restart'), onClick: p.onRestart }}
            >
              {null}
            </PowerState>
          </div>
        )}
        {!overview && p.sw.phase !== 'idle' && <SwitchOverlay sw={p.sw} currentName={p.currentName} onRetry={p.onRetry} onDismiss={p.onDismiss} />}
        {dev && p.characterId && !blocked && !p.bare && <ViewCube turn={inspect.turn} tilt={inspect.tilt} aim={inspect.aim} spin={inspect.spin} />}
        {p.characterId && inspect.moved && !p.bare && <ResetKey onClick={inspect.reset} />}
      </div>
      {mode === 'detail' ? (
        <div className={styles.slot} data-g="info">
          {line && (
            <span className={styles.tag} role="status" data-tone={line.tone}>
              <Diamond tone={line.tone === 'warn' ? 'orange' : 'yellow'} size={6} />
              <span className={styles.tagT}>{line.text}</span>
            </span>
          )}
        </div>
      ) : (
        <div className={styles.details} data-g="info">
          {/* The state row takes the place of 在做 while she is not running or a switch is on. */}
          {p.name && <NameBlock name={p.name} en={p.en} active={p.active && !p.hidden} voice={p.voice} facts={p.facts} onPersona={p.onPersona} pack={p.pack} activity={overview && p.sw.phase !== 'idle' ? null : p.activity} offline={p.offline} />}
          {overview && p.characterId === '' && p.sw.phase === 'idle' && (
            <span className={styles.tag} role="status">{t('stage.none')}</span>
          )}
          {overview && p.offline && p.characterId !== '' && !p.manage && (p.unloadable ? <UnloadableRow title={t('name.unloadable')} {...p.unloadable} />
            : <OfflineRow backoff={p.backoff} hidden={p.hidden === true} onRestart={p.onRestart} />)}
          {overview && p.sw.phase !== 'idle' && <SwitchRow sw={p.sw} currentName={p.currentName} onRetry={p.onRetry} onDismiss={p.onDismiss} />}
          {!overview && previewNote}
        </div>
      )}
      {overview && <div className={styles.pv}>{previewNote}</div>}
    </div>
  );
}

/**
 * The preview loading bar's share: the load's own while it runs, then 1 after a load that ended without failing, until the bar's done sweep has run (onDone); null draws no bar.
 * A load that reaches 100 % and sweeps before it ends drops the bar as soon as it ends.
 */
function useHeldLoad(progress: number | null, failed: boolean): { fraction: number; onDone: () => void } | null {
  const [prev, setPrev] = useState(progress);
  const [held, setHeld] = useState(false);
  const [swept, setSwept] = useState(false);
  if (progress !== prev) {
    setPrev(progress);
    if (progress == null) setHeld(prev != null && !failed && !swept);
    else {
      setHeld(false);
      if (progress < 1) setSwept(false);
    }
  }
  if (progress == null && !(held && !failed)) return null;
  return { fraction: progress ?? 1, onDone: () => (progress == null ? setHeld(false) : setSwept(true)) };
}

/** 镜头回正: back to the default view, only while the view is off it. */
function ResetKey({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation('character');
  return (
    <span className={styles.reset}>
      <IconBtn icon="look" label={t('stage.resetView')} onClick={onClick} />
    </span>
  );
}

/** 切换中：「正在切换到 X · 输入暂停」；失败时节点链停在外壳报出的那一格并写原因。 */
function SwitchOverlay({ sw, currentName, onRetry, onDismiss }: { sw: Exclude<SwitchState, { phase: 'idle' }>; currentName: string; onRetry: () => void; onDismiss: () => void }) {
  const { t } = useTranslation(['character', 'common']);
  // The shell reports a stage only when a switch fails, so a running switch shows no progress.
  const at = sw.phase === 'failed' ? sw.stage : null;
  const nodes: ChainNode[] =
    at == null
      ? []
      : SWITCH_STAGES.map((stage, i) => ({
          label: SWITCH_STAGE_LABELS[stage],
          state: i === at ? 'broken' : i < at ? 'done' : 'unreachable',
          sub: i === at ? t('stage.stoppedHere') : i < at ? t('stage.done') : '',
        }));
  const failed = sw.phase === 'failed';
  const ref = useRef<HTMLDivElement>(null);
  useExitFade(ref);
  return (
    <div ref={ref} className={styles.ovl} data-theme="dark" role={failed ? 'alert' : 'status'}>
      <b>{failed ? t('stage.switchFailed', { name: sw.target.name }) : t('name.switching', { name: sw.target.name })}</b>
      <span className={styles.cap}>{failed ? t('name.still', { name: currentName }) : t('name.inputPaused')}</span>
      {!failed && <LoadBar fraction={0} indeterminate tone="dark" bare />}
      {nodes.length > 0 && (
        <div className={styles.chain}>
          <NodeChain label={t('heads.switchTo', { name: sw.target.name })} nodes={nodes} size="compact" />
        </div>
      )}
      {failed && (
        <>
          {sw.failure ? (
            <div className={styles.ovlNotice}>
              <ErrorNotice inline onDark failure={sw.failure} component={sw.component} />
              <FixActions code={sw.failure.code} omit={NOTICE_OFFERS} />
            </div>
          ) : (
            <span className={styles.fail}>■ {sw.reason}</span>
          )}
          <div className={styles.ovlRow}>
            <Btn size="sm" variant="ghost" onClick={onDismiss}>
              {t('common:actions.close')}
            </Btn>
            <Btn size="sm" variant="secondary" onClick={onRetry}>
              {t('common:actions.retry')}
            </Btn>
          </div>
        </>
      )}
    </div>
  );
}
