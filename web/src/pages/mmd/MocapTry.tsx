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
import { get } from '../../bridge/agentd';
import { MOCAP_SERVICE, type WireComponents } from '../../bridge/components';
import type { Toast } from '../../shell/feedback';
import i18next from '../../i18n';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { testMocap } from '../settings/api';
import { noMocapVersion } from '../settings/groups/Components';
import { offReason, switchRoute } from '../../shell/switches';
import { Btn, SecHead, SRow, Switch } from '../../ui';
import { DarkRow, GameSeg, LoadBar } from '../../ui/game';
import rowStyles from '../character/SettingRows.module.css';
import { refusal } from './labels';
import { ReadError } from './Library';
import styles from './MocapTry.module.css';

interface MocapTryProps {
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
  'weights_missing',
] as const;
const known = (reason: string): reason is (typeof REASONS)[number] => (REASONS as readonly string[]).includes(reason);

function mocapReason(reason: string): string {
  return known(reason) ? i18next.t(`mmd:mocap.reason.${reason}`) : i18next.t('mmd:mocap.reason.other');
}

/** Why the health check failed; one it has no words for reads as an unreachable service, not as a failed capture. */
const unreachable = (reason: string) => mocapReason(known(reason) ? reason : 'unreachable');

/** The engine a clip was made with, as 识别方式 names it; one it does not name reads as 自动. */
const ENGINE_LABEL: Record<string, 'mocap.instant' | 'mocap.gpu'> = { instant: 'mocap.instant', gemx_fah: 'mocap.gpu' };

// agentd's ALLOWED_VIDEO_EXTS; it reads a name without an extension as an MP4.
const VIDEO_EXTS = ['mp4', 'mov', 'webm', 'mkv', 'avi'];
const videoTypeOk = (name: string) => {
  const dot = name.lastIndexOf('.');
  return dot <= 0 || VIDEO_EXTS.includes(name.slice(dot + 1).toLowerCase());
};

// agentd's MAX_VIDEO_BYTES (agent/agentd/mocap/service.py).
const MAX_VIDEO_MB = 256;

const codeOf = (e: unknown) => (e as { code?: string } | null)?.code ?? '';

/** A failed call's toast: `key` is the whole sentence, the renderer's answer its reason. */
const failed = (key: 'pickFailed' | 'playFailed', toast: Toast) => (e: unknown) => {
  toast(i18next.t(`mmd:mocap.${key}`, { reason: refusal(e) }), { severity: 'danger' });
};

export function MocapTry(p: MocapTryProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  const [off, setOff] = useState<boolean | null>(null);
  // 应用内置 has no version for this computer, so 前往连接 cannot lead to an install.
  const [unpublished, setUnpublished] = useState(false);
  const [unread, setUnread] = useState(false);
  // Why the set-up service did not answer 设置 › 测试's call on entering; null while it did or is not asked yet.
  const [down, setDown] = useState<string | null>(null);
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

  const stopLiveStream = (reportError = false) => {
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
    if (wasStarted) {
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
      stopLiveStream();
    };
  }, []);

  const checkService = () =>
    void testMocap().then(
      (r) => live.current && setDown(r.ok ? null : unreachable(r.reason ?? '')),
      (e: unknown) => live.current && setDown(unreachable(codeOf(e))),
    );

  const readServices = () => {
    setUnread(false);
    setDown(null);
    getBridge()
      .services.read()
      // 应用内置 is there once it is installed.
      .then(({ mocap }) =>
        mocap.mode === 'app'
          ? get<WireComponents>('/components').then((b) => ({ none: !b.store.installed.some((c) => c.id === MOCAP_SERVICE), unpublished: noMocapVersion(b) }))
          : { none: mocap.mode === 'off', unpublished: false },
      )
      .then(
        ({ none, unpublished }) => {
          if (!live.current) return;
          setOff(none);
          setUnpublished(unpublished);
          if (!none) checkService();
        },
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
    stopLiveStream();
  }, [p.character]);

  // A hidden window draws no frames, so the follow would wait on one while its capture stays open.
  useEffect(() => {
    const hide = () => {
      if (document.visibilityState !== 'hidden' || !hostStartedRef.current) return;
      stopLiveStream();
      setLiveError(t('mocap.hiddenStopped'));
    };
    document.addEventListener('visibilitychange', hide);
    return () => document.removeEventListener('visibilitychange', hide);
  }, []);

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
          setLiveError(mocapReason(codeOf(e)));
        },
      );
  };

  useEffect(() => {
    if (p.hidden || !enabled || off === true || sourceMode !== 'live') {
      stopLiveStream();
      // Shown again, the tab reads them anew; till then their thumbnails are only held.
      if (p.hidden) setSources((s) => (s.length ? [] : s));
    } else if (off === false) {
      refreshSources();
    }
  }, [enabled, off, sourceMode, p.hidden]);

  const inputs = `${video?.handle ?? ''}|${engine}|${includeHands}|${animeStyle}`;
  const now = run.character === p.character && run.inputs === inputs ? run.run : ({ phase: 'idle' } as const);
  const canCapture = video != null;

  const startLive = async () => {
    if (liveActiveRef.current) {
      stopLiveStream();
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
      while (mine()) {
        const result = await getBridge().mocap.pushFrame({ streamId, ...liveOptsRef.current });
        if (!mine()) return;
        if (!result.ok) {
          if (result.reason === 'no_service') setOff(true);
          setLiveError(mocapReason(result.reason));
          return stopLiveStream();
        }
        if (result.preview) setPreview('data:image/jpeg;base64,' + result.preview);
        // A picture read again within the same frame comes with dt 0: it keeps the rate shown.
        // Whole milliseconds, as the status shows them: readings it would show the same leave the page undrawn.
        setLiveStats((prev) => {
          const next: LiveStats = {
            fps: result.dt > 0 ? Math.round(10 / result.dt) / 10 : (prev?.fps ?? 0),
            totalMs: Math.max(1, Math.round(result.latencyMs)),
            detected: result.detected,
            detectedFace: result.detectedFace,
            faceControls: result.faceControls,
            delivered: result.delivered,
          };
          return prev && (Object.keys(next) as (keyof LiveStats)[]).every((k) => prev[k] === next[k]) ? prev : next;
        });
        await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
      }
    } catch (e) {
      if (mine()) {
        setLiveError(mocapReason(codeOf(e)));
        stopLiveStream();
      }
    }
  };

  const pickVideo = () => {
    void getBridge()
      .files.pickFile({ purpose: 'mocap_video' })
      .then(
        (picked) => {
          if (!live.current || !picked) return;
          if (!videoTypeOk(picked.displayName)) {
            p.toast(t('mocap.pickFailed', { reason: mocapReason('unsupported_video_format') }), { severity: 'danger' });
            return;
          }
          // A size the shell could not read is left for the service to judge.
          const size = picked.size ?? null;
          if (size === 0 || (size != null && size > MAX_VIDEO_MB * 1024 * 1024)) {
            p.toast(t('mocap.pickFailed', { reason: size === 0 ? t('mocap.videoEmpty') : t('mocap.videoTooLarge', { limit: MAX_VIDEO_MB }) }), { severity: 'danger' });
            return;
          }
          setVideo(picked);
        },
        failed('pickFailed', p.toast),
      );
  };

  const capture = () => {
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
          <p className={styles.why}>{t(unpublished ? 'mocap.noServiceUnpublished' : 'mocap.noService')}</p>
          <Btn variant="primary" size="lg" go onClick={() => navigate({ page: 'settings', group: 'perm', item: 'svc_mocap' })}>
            {t('mocap.connect')}
          </Btn>
        </div>
      );
    }
  }

  const busy = now.phase === 'busy';
  const file = sourceMode === 'file';
  const cut = pluginOff ? null : down;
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
      {cut && (
        <div className={styles.turnOn} data-mocap="unreachable" role="status">
          <span>{t('mocap.unreachableNow', { reason: cut })}</span>
          <Btn variant="primary" size="lg" go onClick={() => navigate({ page: 'settings', group: 'perm', item: 'svc_mocap' })}>
            {t('mocap.connect')}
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
            disabled={pluginOff != null || busy || liveActive || starting}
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
              <Btn variant="secondary" disabled={pluginOff != null || liveActive || starting || loadingSources} disabledReason={pluginOff ?? undefined} onClick={refreshSources}>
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
                          disabled={liveActive || starting}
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
              <Btn size="deck" icon="stop" onClick={() => stopLiveStream(true)}>
                {t('mocap.stopLive')}
              </Btn>
            ) : (
              <Btn variant={pluginOff ? 'secondary' : 'primary'} icon="bolt" loading={starting} disabled={pluginOff != null || cut != null || livePose === false || loadingSources || !selectedSourceId} disabledReason={pluginOff ?? cut ?? (livePose === false ? t('mocap.noLivePose') : loadingSources ? t('mocap.refreshing') : t('mocap.noSources'))} onClick={() => void startLive()}>
                {t('mocap.startLive')}
              </Btn>
            )}
          </div>
          {liveActive && !liveStats && (
            <div role="status" aria-label={t('mocap.liveReady')}>
              <DarkRow mark="new" state="busy" title={t('mocap.liveReady')} sub={t('mocap.liveReadySub')} />
            </div>
          )}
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
                title={t('mocap.clipTitle', { seconds: now.clip.seconds.toFixed(1), engine: t(ENGINE_LABEL[now.clip.engine] ?? 'mocap.auto') })}
                sub={t('mocap.clipSub', { frames: now.clip.quality.self_collision_frames ?? 0, deg: (now.clip.quality.finger_lateral_max_deg ?? 0).toFixed(1) })}
              />
              <div className={styles.keys}>
                <Btn size="deck" icon="play" disabled={pluginOff != null} disabledReason={pluginOff ?? undefined} onClick={() => play(now.clip.id)}>
                  {t('common:actions.play')}
                </Btn>
                <Btn size="deck" icon="refresh" disabled={pluginOff != null || !canCapture} disabledReason={pluginOff ?? undefined} onClick={capture}>
                  {t('mocap.again')}
                </Btn>
              </div>
            </div>
          ) : (
            <div className={styles.keys}>
              <Btn variant="primary" disabled={pluginOff != null || cut != null || !canCapture} disabledReason={pluginOff ?? cut ?? t('mocap.pickFirst')} onClick={capture}>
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
