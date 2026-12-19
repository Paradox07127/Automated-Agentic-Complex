// MMD ›「视频动捕」: follow a shared screen live or pick a local video, run the external mocap service + anime retarget, and preview on stage.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  getBridge,
  type MocapCaptureOptions,
  type MocapCaptureResult,
  type MocapEngine,
  type MocapScreenSource,
  type PickedHandle,
} from '../../bridge';
import type { Toast } from '../../shell/feedback';
import i18next from '../../i18n';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { offReason, switchRoute } from '../../shell/switches';
import { Btn, SecHead, SRow, Switch } from '../../ui';
import { DarkRow, GameSeg, LoadBar } from '../../ui/game';
import rowStyles from '../character/SettingRows.module.css';
import { ReadError } from './Library';
import styles from './MocapTry.module.css';

export interface MocapTryProps {
  /** The character the page shows; a clip made for another one is dropped. */
  character: string;
  toast: Toast;
  /** Its tab is not shown: the pane keeps its result, reads nothing and ends a live follow. */
  hidden: boolean;
}

type SourceMode = 'live' | 'file';

interface LiveStats {
  fps: number;
  totalMs: number;
  analyzeMs: number;
  retargetMs: number;
  detected: boolean;
  detectedFace: boolean;
  faceControls: number;
  delivered: boolean;
}

type Run =
  | { phase: 'idle' }
  | { phase: 'busy' }
  | { phase: 'done'; clip: Extract<MocapCaptureResult, { ok: true }> }
  | { phase: 'failed'; reason: string };

const REASONS = [
  'no_service',
  'offline',
  'invalid_handle',
  'capture_unavailable',
  'retarget_failed',
  'plugin_off',
  'timeout',
  'unreachable',
  'ensure_failed',
  'video_not_found',
  'unsupported_video_format',
  'invalid_video_size',
  'no_mocap',
  'permission_denied',
] as const;
const known = (reason: string): reason is (typeof REASONS)[number] => (REASONS as readonly string[]).includes(reason);

function mocapReason(reason: string): string {
  return known(reason) ? i18next.t(`mmd:mocap.reason.${reason}`) : i18next.t('mmd:mocap.reason.other');
}

const codeOf = (e: unknown) => (e as { code?: string } | null)?.code ?? '';

/** A failed call's toast: `key` is the whole sentence, the renderer's answer its reason. */
const failed = (key: 'pickFailed' | 'playFailed', toast: Toast) => (e: unknown) => {
  const code = (e as { code?: string } | null)?.code;
  toast(i18next.t(`mmd:mocap.${key}`, { reason: i18next.t(code === 'not_implemented' ? 'features:character.notSupported' : 'features:character.rendererNoResponse') }), { severity: 'danger' });
};

export function MocapTry(p: MocapTryProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  const [off, setOff] = useState<boolean | null>(null);
  const [unread, setUnread] = useState(false);
  const [sourceMode, setSourceMode] = useState<SourceMode>('live');
  const [video, setVideo] = useState<PickedHandle | null>(null);
  const [engine, setEngine] = useState<MocapEngine>('auto');
  const [includeHands, setIncludeHands] = useState(true);
  const [includeFace, setIncludeFace] = useState(true);
  const [animeStyle, setAnimeStyle] = useState(true);
  // A clip belongs to the video and settings it was made from.
  const [run, setRun] = useState<{ character: string; inputs: string; run: Run }>({ character: p.character, inputs: '', run: { phase: 'idle' } });
  const [sources, setSources] = useState<MocapScreenSource[]>([]);
  const [sourcesLoaded, setSourcesLoaded] = useState(false);
  const [selectedSourceId, setSelectedSourceId] = useState<string>('');
  const [loadingSources, setLoadingSources] = useState(false);
  const [starting, setStarting] = useState(false);
  const [liveActive, setLiveActive] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveStats, setLiveStats] = useState<LiveStats | null>(null);
  // Null until the renderer's hello is known: the button stays on.
  const [livePose, setLivePose] = useState<boolean | null>(null);
  const live = useRef(true);
  const asked = useRef(0);
  const [preview, setPreview] = useState('');
  const liveActiveRef = useRef(false);
  const streamIdRef = useRef('live-1');
  // The shell was told of the follow in streamIdRef and not yet of its end.
  const hostStartedRef = useRef(false);
  // One per live follow: a stream or pump of an ended one stops instead of running beside the next.
  const session = useRef(0);
  const liveOptsRef = useRef({ includeHands: true, includeFace: true, animeStyle: true });
  liveOptsRef.current = { includeHands, includeFace, animeStyle };
  const enabled = usePlugins().motion_capture;

  const stopLiveStream = (notifyHost = true, reportError = false) => {
    const wasStarted = hostStartedRef.current;
    hostStartedRef.current = false;
    liveActiveRef.current = false;
    session.current += 1;
    if (live.current) {
      setPreview('');
      setLiveActive(false);
      setStarting(false);
      setLiveStats(null);
    }
    if (notifyHost && wasStarted) {
      void getBridge()
        .mocap.stopLive({ streamId: streamIdRef.current })
        .catch((e: unknown) => {
          if (reportError) p.toast(t('mocap.stopFailed', { reason: mocapReason(codeOf(e)) }), { severity: 'danger' });
        });
    }
  };

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      stopLiveStream(true);
    };
  }, []);

  const readServices = () => {
    setUnread(false);
    getBridge()
      .services.read()
      .then(
        (records) => live.current && setOff(records.mocap.mode === 'off'),
        () => live.current && setUnread(true),
      );
  };

  // With the plug-in off its controls show disabled beside 去开启: nothing is read.
  useEffect(() => {
    if (!enabled || p.hidden) return;
    readServices();
    getBridge()
      .avatar.details()
      .then(
        (d) => live.current && setLivePose(d.livePose),
        () => live.current && setLivePose(null),
      );
  }, [enabled, p.hidden]);

  useEffect(() => {
    stopLiveStream(true);
  }, [p.character]);

  const refreshSources = () => {
    setLoadingSources(true);
    setLiveError(null);
    void getBridge()
      .mocap.listSources()
      .then(
        (list) => {
          if (!live.current) return;
          setSources(list);
          setSourcesLoaded(true);
          setSelectedSourceId((prev) => (prev && list.some((s) => s.id === prev) ? prev : list[0]?.id ?? ''));
          setLoadingSources(false);
        },
        (e: unknown) => {
          if (!live.current) return;
          setSourcesLoaded(true);
          setLoadingSources(false);
          setLiveError(mocapReason(codeOf(e) || 'capture_unavailable'));
        },
      );
  };

  useEffect(() => {
    if (p.hidden || !enabled || off === true || sourceMode !== 'live') {
      stopLiveStream(true);
    } else if (enabled && off === false) {
      refreshSources();
    }
  }, [enabled, off, sourceMode, p.hidden]);

  const inputs = `${video?.handle ?? ''}|${engine}|${includeHands}|${animeStyle}`;
  const now = run.character === p.character && run.inputs === inputs ? run.run : ({ phase: 'idle' } as const);
  const canCapture = sourceMode === 'file' ? Boolean(video) : true;

  const startLive = async () => {
    if (liveActiveRef.current) {
      stopLiveStream(true);
      return;
    }
    const s = ++session.current;
    const mine = () => live.current && s === session.current;
    setLiveError(null);
    setLiveStats(null);
    if (!selectedSourceId) {
      setLiveError(mocapReason('capture_unavailable'));
      return;
    }
    setStarting(true);
    const streamId = `live-${Date.now().toString(36)}-${s}`;
    streamIdRef.current = streamId;
    hostStartedRef.current = true;
    try {
      const opened = await getBridge().mocap.startLive({ streamId, sourceId: selectedSourceId });
      if (!mine()) return;
      if (!opened.ok) {
        setLiveError(mocapReason(opened.reason ?? 'capture_unavailable'));
        return stopLiveStream();
      }
      liveActiveRef.current = true;
      setLiveActive(true);
      setStarting(false);
      // A consumer pulls the latest frame only when its last inference returned.
      while (mine()) {
        const start = performance.now();
        const result = await getBridge().mocap.pushFrame({ streamId, ...liveOptsRef.current });
        if (!mine()) return;
        if (!result.ok) {
          if (result.reason === 'no_service') setOff(true);
          setLiveError(mocapReason(result.reason));
          return stopLiveStream();
        }
        if (result.preview) setPreview('data:image/jpeg;base64,' + result.preview);
        setLiveStats({
          fps: Math.round(10 / result.dt) / 10,
          totalMs: Math.max(1, performance.now() - start),
          analyzeMs: Number(result.timingMs.analyze ?? 0),
          retargetMs: Number(result.timingMs.retarget ?? 0),
          detected: result.detected,
          detectedFace: result.detectedFace,
          faceControls: result.faceControls,
          delivered: result.delivered,
        });
        await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
      }
    } catch (e) {
      if (mine()) {
        setLiveError(mocapReason(codeOf(e) || 'capture_unavailable'));
        stopLiveStream();
      }
    }
  };

  const pickVideo = () => {
    void getBridge()
      .files.pickFile({ purpose: 'mocap_video' })
      .then(
        (picked) => {
          if (live.current && picked) setVideo(picked);
        },
        failed('pickFailed', p.toast),
      );
  };

  const capture = () => {
    if (!canCapture || sourceMode === 'live') return;
    const character = p.character;
    const k = ++asked.current;
    const mine = () => live.current && k === asked.current;
    setRun({ character, inputs, run: { phase: 'busy' } });
    const opts: MocapCaptureOptions = {
      handle: video!.handle,
      engine,
      includeHands,
      // The stage preview plays a made clip without its face track.
      includeFace: false,
      animeStyle,
      maxSeconds: 15,
    };
    getBridge()
      .mocap.captureVideo(opts)
      .then(
        (r) => {
          if (!mine()) return;
          if (!r.ok && r.reason === 'no_service') setOff(true);
          setRun({ character, inputs, run: r.ok ? { phase: 'done', clip: r } : { phase: 'failed', reason: mocapReason(r.reason) } });
        },
        (e: unknown) => mine() && setRun({ character, inputs, run: { phase: 'failed', reason: mocapReason(codeOf(e)) } }),
      );
  };

  const play = (id: string) =>
    void getBridge()
      .avatar.preview.playGenerated(id)
      .then((ok) => ok || p.toast(t('mocap.noStage'), { severity: 'warning' }), failed('playFailed', p.toast));

  // Why every control is off: the plug-in is.
  const pluginOff = enabled ? null : offReason('motion_capture');
  if (!pluginOff) {
    if (unread) {
      return (
        <div data-mocap="unread">
          <ReadError message={t('mocap.unread')} onRetry={readServices} />
        </div>
      );
    }
    if (off === null) return null;
    if (off) {
      return (
        <div className={styles.connect} data-mocap="off">
          <Btn variant="primary" size="lg" go onClick={() => navigate({ page: 'settings', group: 'perm', item: 'svc_mocap' })}>
            {t('mocap.connect')}
          </Btn>
        </div>
      );
    }
  }

  const busy = now.phase === 'busy';
  const file = sourceMode === 'file';
  const row = (id: string, title: string, desc: string | undefined, control: ReactNode, children?: ReactNode) => (
    <SRow id={id} title={title} desc={desc} className={`${rowStyles.row} ${styles.row}`} control={control}>
      {children}
    </SRow>
  );
  const toggle = (id: string, title: string, desc: string | undefined, on: boolean, set: (v: boolean) => void) =>
    row(id, title, desc, <Switch checked={on} label={title} disabled={pluginOff != null || (file && busy)} disabledReason={pluginOff ?? undefined} onChange={set} />);
  return (
    <div className={styles.pane} data-mocap="">
      {pluginOff && (
        <div className={styles.turnOn} data-mocap="plugin-off">
          <span>{pluginOff}</span>
          <Btn variant="primary" size="lg" go onClick={() => navigate(switchRoute('motion_capture'))}>
            {t('mocap.turnOn')}
          </Btn>
        </div>
      )}
      <SecHead title={t('mocap.sourceHead')} />
      <div className={styles.rows} data-theme="dark">
        {row(
          'mocap_source',
          t('mocap.source'),
          t('mocap.sourceDesc'),
          <GameSeg
            label={t('mocap.sourceHead')}
            value={sourceMode}
            options={[
              { value: 'live', label: t('mocap.live') },
              { value: 'file', label: t('mocap.file') },
            ]}
            disabled={pluginOff != null || busy || liveActive}
            onChange={(v) => setSourceMode(v as SourceMode)}
          />,
        )}
        {file
          ? row(
              'mocap_video',
              t('mocap.video'),
              video ? video.displayName : t('mocap.noVideo'),
              <Btn variant="secondary" disabled={pluginOff != null || busy} disabledReason={pluginOff ?? undefined} onClick={pickVideo}>
                {t('mocap.pickVideo')}
              </Btn>,
            )
          : row(
              'mocap_screen',
              t('mocap.screen'),
              sourcesLoaded && !loadingSources && sources.length === 0 && !liveError && pluginOff == null ? t('mocap.noSources') : t('mocap.screenDesc'),
              <Btn variant="secondary" disabled={pluginOff != null || liveActive || loadingSources} disabledReason={pluginOff ?? undefined} onClick={refreshSources}>
                {t(loadingSources ? 'mocap.refreshing' : 'mocap.refresh')}
              </Btn>,
              sources.length > 0 && (
                <div className={styles.sources} role="listbox" aria-label={t('mocap.sourcesAria')}>
                  {sources.map((src) => {
                    const selected = selectedSourceId === src.id;
                    return (
                      <div key={src.id} className={styles.source} role="option" aria-selected={selected}>
                        {src.thumbnailDataUrl && <img className={styles.thumb} src={src.thumbnailDataUrl} alt="" />}
                        <Btn
                          size="sm"
                          variant={selected ? 'secondary' : 'ghost'}
                          pressed={selected}
                          disabled={liveActive}
                          disabledReason={t('mocap.lockedSource')}
                          onClick={() => setSelectedSourceId(src.id)}
                        >
                          {src.name}
                        </Btn>
                      </div>
                    );
                  })}
                </div>
              ),
            )}
      </div>
      <SecHead title={t('mocap.recognition')} />
      <div className={styles.rows} data-theme="dark">
        {toggle('mocap_hands', t('mocap.hands'), t('mocap.handsDesc'), includeHands, setIncludeHands)}
        {!file && toggle('mocap_face', t('mocap.face'), t('mocap.faceDesc'), includeFace, setIncludeFace)}
        {toggle('mocap_anime', t('mocap.anime'), t('mocap.animeDesc'), animeStyle, setAnimeStyle)}
        {file &&
          row(
            'mocap_engine',
            t('mocap.engine'),
            t('mocap.engineDesc'),
            <GameSeg
              label={t('mocap.engine')}
              value={engine}
              options={[
                { value: 'auto', label: t('mocap.auto') },
                { value: 'instant', label: t('mocap.instant') },
                { value: 'gemx_fah', label: t('mocap.gpu') },
              ]}
              disabled={pluginOff != null || busy}
              onChange={(v) => setEngine(v as MocapEngine)}
            />,
          )}
      </div>

      {!file ? (
        <>
          {liveActive && preview && <img src={preview} className={styles.preview} alt={t('mocap.previewAria')} />}
          <div className={styles.keys}>
            {liveActive ? (
              <Btn size="deck" icon="stop" onClick={() => stopLiveStream(true, true)}>
                {t('mocap.stopLive')}
              </Btn>
            ) : (
              <Btn variant={pluginOff ? 'secondary' : 'primary'} icon="bolt" loading={starting} disabled={pluginOff != null || livePose === false} disabledReason={pluginOff ?? t('mocap.noLivePose')} onClick={() => void startLive()}>
                {t('mocap.startLive')}
              </Btn>
            )}
          </div>
          {liveStats && (
            <div role="status" aria-label={t('mocap.statsAria')}>
              <DarkRow
                mark="ok"
                title={t('mocap.statsTitle', { fps: liveStats.fps.toFixed(1), ms: Math.round(liveStats.totalMs) })}
                sub={`${t(liveStats.detected ? 'mocap.bodyLocked' : 'mocap.bodySearching')} │ ${liveStats.detectedFace ? t('mocap.faceControls', { n: liveStats.faceControls }) : t('mocap.noFace')} │ ${t(liveStats.delivered ? 'mocap.deskSync' : 'mocap.analyzeOnly')}`}
              />
            </div>
          )}
          {liveError && (
            <div role="alert">
              <DarkRow mark="warn" title={t('mocap.liveStopped')} sub={liveError} />
            </div>
          )}
        </>
      ) : (
        <>
          {busy ? (
            <LoadBar fraction={0} name={t('mocap.extracting')} indeterminate />
          ) : now.phase === 'done' ? (
            <div className={styles.done} role="group" aria-label={t('mocap.extracted')}>
              <DarkRow
                mark="ok"
                title={t('mocap.clipTitle', { seconds: now.clip.seconds.toFixed(1), engine: now.clip.engine })}
                sub={t('mocap.clipSub', { frames: now.clip.quality.self_collision_frames ?? 0, deg: Number(now.clip.quality.finger_lateral_max_deg ?? 0).toFixed(1) })}
              />
              <div className={styles.keys}>
                <Btn size="deck" icon="play" onClick={() => play(now.clip.id)}>
                  {t('common:actions.play')}
                </Btn>
                <Btn size="deck" icon="refresh" disabled={!canCapture} onClick={capture}>
                  {t('mocap.again')}
                </Btn>
              </div>
            </div>
          ) : (
            <div className={styles.keys}>
              <Btn variant="primary" disabled={pluginOff != null || !canCapture} disabledReason={pluginOff ?? t('mocap.pickFirst')} onClick={capture}>
                {t('mocap.start')}
              </Btn>
            </div>
          )}
          {now.phase === 'failed' && (
            <div role="alert">
              <DarkRow mark="warn" title={t('mocap.nothing')} sub={now.reason} />
            </div>
          )}
        </>
      )}
    </div>
  );
}
