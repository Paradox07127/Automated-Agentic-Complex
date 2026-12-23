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

export interface StageStatus {
  text: ReactNode;
  tone?: 'warn';
}

export interface StageProps {
  name: string;
  en?: string | undefined;
  active?: boolean | undefined;
  voice?: VoiceBinding | null | undefined;
  facts?: NameFacts | undefined;
  onPersona?: (() => void) | undefined;
  pack?: PackActions | undefined;
  mode: StageMode;
  activity: string | null;
  offline: boolean;
  /** supervisor.state backoff seconds. */
  backoff: number | null;
  hidden?: boolean;
  onRestart: () => void;
  unloadable?: UnloadableActions | null | undefined;
  manage?: boolean;
  sw: SwitchState;
  switching?: boolean;
  currentName: string;
  onRetry: () => void;
  onDismiss: () => void;
  status?: StageStatus | null | undefined;
  deck?: boolean;
  characterId?: string;
  previewAction?: string | undefined;
  previewAppearance?: string | undefined;
  previewRequest?: number | undefined;
  loop?: boolean;
  bare?: boolean;
}

export type StageMode = 'overview' | 'detail';

export function StageSkel() {
  return (
    <div className={styles.frame} data-mode="overview">
      <div className={styles.stage} data-stage="" aria-busy="true" />
    </div>
  );
}

export function Stage(p: StageProps) {
  const { t } = useTranslation('character');
  const dev = useDevMode();
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [grip, setGrip] = useState<HTMLDivElement | null>(null);
  const blocked = p.offline || p.sw.phase !== 'idle' || !!p.switching;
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
  useEffect(() => {
    if (p.bare) inspect.reset();
  }, [p.bare]);
  const load = useHeldLoad(preview.progress, preview.phase === 'failed');
  const overview = p.mode === 'overview';
  const warn = p.status?.tone === 'warn' ? p.status : null;
  const line: StageStatus | null =
    warn ??
    (preview.phase === 'failed'
      ? {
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
    <div className={styles.frame} data-stage="" data-mode={p.mode} data-deck={(!overview && p.deck) || undefined}>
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
        {p.characterId && inspect.moved && !p.bare && (
          <span className={styles.reset}>
            <IconBtn icon="look" label={t('stage.resetView')} onClick={inspect.reset} />
          </span>
        )}
      </div>
      {!overview ? (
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
          {p.name && <NameBlock name={p.name} en={p.en} active={p.active && !p.hidden} voice={p.voice} facts={p.facts} onPersona={p.onPersona} pack={p.pack} activity={p.sw.phase !== 'idle' ? null : p.activity} offline={p.offline} />}
          {p.characterId === '' && p.sw.phase === 'idle' && (
            <span className={styles.tag} role="status">{t('stage.none')}</span>
          )}
          {p.offline && p.characterId !== '' && !p.manage && (p.unloadable ? <UnloadableRow title={t('name.unloadable')} {...p.unloadable} />
            : <OfflineRow backoff={p.backoff} hidden={p.hidden === true} onRestart={p.onRestart} />)}
          {p.sw.phase !== 'idle' && <SwitchRow sw={p.sw} currentName={p.currentName} onRetry={p.onRetry} onDismiss={p.onDismiss} />}
        </div>
      )}
      {overview && (
        <div className={styles.pv}>
          {preview.phase === 'failed' && (
            <div className={styles.ovlRow} role="status">
              <ErrorNotice inline failure={preview.failure} component="preview" onRetry={preview.retry} />
              <FixActions code={preview.failure.code} omit={NOTICE_OFFERS} />
            </div>
          )}
        </div>
      )}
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
