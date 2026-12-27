import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Failure } from '../../domain/errorText';
import { FixActions, NOTICE_OFFERS } from '../../features/fix';
import { ErrorNotice } from '../../features/error';
import { Btn, Icon, IconBtn, PageEmpty } from '../../ui';
import { Diamond, LoadBar, PowerState } from '../../ui/game';
import { NameBlock, OfflineRow, SwitchStatus, UnloadableRow, type NameFacts, type PackActions, type UnloadableActions, type VoiceBinding } from './NameBlock';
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
  pack?: PackActions | undefined;
  mode: StageMode;
  activity: string | null;
  offline: boolean;
  /** supervisor.state backoff seconds. */
  backoff: number | null;
  hidden?: boolean;
  /** Why the avatar process stopped. */
  failure?: Failure | null;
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
  /** Null for a character without a model on this device. An empty string means none is selected. */
  characterId: string | null;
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
  const shown = useRuntimeSnapshot()?.character.shown ?? null;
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
        {p.characterId === null && p.sw.phase === 'idle' && <PageEmpty mark={<Icon name="user" />} title={t('name.noModel')} desc={t('name.noModelHint')} />}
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
        {!overview && p.sw.phase !== 'idle' && <SwitchStatus onStage sw={p.sw} currentName={p.currentName} onRetry={p.onRetry} onDismiss={p.onDismiss} />}
        {p.characterId && inspect.moved && !p.bare && (
          <span className={styles.reset}>
            <IconBtn icon="look" label={t('stage.resetView')} onClick={inspect.reset} />
          </span>
        )}
      </div>
      {dev && p.characterId && !blocked && !p.bare && <ViewCube className={styles.cube} turn={inspect.turn} tilt={inspect.tilt} aim={inspect.aim} spin={inspect.spin} />}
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
          {p.name && <NameBlock name={p.name} en={p.en} active={p.active && !p.hidden && !p.offline} voice={p.voice} facts={p.facts} pack={p.pack} activity={p.sw.phase !== 'idle' ? null : p.activity} offline={p.offline} />}
          {p.characterId === '' && p.sw.phase === 'idle' && (
            <span className={styles.tag} role="status">{t('stage.none')}</span>
          )}
          {p.offline && p.characterId !== '' && !p.manage && (p.unloadable ? <UnloadableRow title={t('name.unloadable')} {...p.unloadable} />
            : <OfflineRow backoff={p.backoff} hidden={p.hidden === true} failure={p.failure ?? null} onRestart={p.onRestart} />)}
          {p.sw.phase !== 'idle' && <SwitchStatus sw={p.sw} currentName={p.currentName} onRetry={p.onRetry} onDismiss={p.onDismiss} />}
        </div>
      )}
      {overview && (
        <div className={styles.pv}>
          {preview.phase === 'failed' && (
            <div className={styles.ovlRow} role="status">
              <ErrorNotice failure={preview.failure} component="preview" onRetry={preview.retry} />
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
