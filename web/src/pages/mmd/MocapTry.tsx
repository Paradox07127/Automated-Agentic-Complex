// MMD ›「视频复刻」: follow a shared screen live or pick a local video, run the external mocap service + anime retarget, and preview on stage.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  getBridge,
  type MocapCaptureOptions,
  type MocapCaptureResult,
  type MocapEngine,
  type MocapScreenSource,
  type PickedHandle,
} from '../../bridge';
import type { Toast } from '../../features/character/feedback';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { switchRoute } from '../../shell/switches';
import { Btn, SecHead, SRow, Switch } from '../../ui';
import { DarkRow, GameSeg, LoadBar, WhiteCapsule, YellowKey } from '../../ui/game';
import { failed } from '../character/operatorScene';
import rowStyles from '../character/SettingRows.module.css';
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

const SOURCE_OPTIONS: Array<{ value: SourceMode; label: string }> = [
  { value: 'live', label: '实时跟跳' },
  { value: 'file', label: '本地视频' },
];

const ENGINE_OPTIONS: Array<{ value: MocapEngine; label: string }> = [
  { value: 'auto', label: '自动' },
  { value: 'instant', label: '本机极速' },
  { value: 'gemx_fah', label: '高精度 GPU' },
];

export function mocapReason(reason: string): string {
  if (reason === 'no_service') return '后台未连接动捕服务';
  if (reason === 'offline') return '后台服务未连通';
  if (reason === 'invalid_handle') return '请重新选择视频文件';
  if (reason === 'capture_unavailable') return '未能获取屏幕或窗口画面';
  if (reason === 'retarget_failed') return '提取的动作未能套用至当前角色';
  if (reason === 'plugin_off') return '请先在设置中开启视频动捕';
  return `提取失败：${reason}`;
}

export function MocapTry(p: MocapTryProps) {
  const [off, setOff] = useState<boolean | null>(null);
  const [sourceMode, setSourceMode] = useState<SourceMode>('live');
  const [video, setVideo] = useState<PickedHandle | null>(null);
  const [engine, setEngine] = useState<MocapEngine>('auto');
  const [includeHands, setIncludeHands] = useState(true);
  const [includeFace, setIncludeFace] = useState(true);
  const [animeStyle, setAnimeStyle] = useState(true);
  // A clip belongs to the video and settings it was made from.
  const [run, setRun] = useState<{ character: string; inputs: string; run: Run }>({ character: p.character, inputs: '', run: { phase: 'idle' } });
  const [sources, setSources] = useState<MocapScreenSource[]>([]);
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
  const streamRef = useRef<MediaStream | null>(null);
  const liveActiveRef = useRef(false);
  const streamIdRef = useRef('live-1');
  // One per live follow: a stream or pump of an ended one stops instead of running beside the next.
  const session = useRef(0);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const liveOptsRef = useRef({ includeHands: true, includeFace: true, animeStyle: true });
  liveOptsRef.current = { includeHands, includeFace, animeStyle };
  const enabled = usePlugins().motion_capture;

  const stopLiveStream = (notifyHost = true) => {
    const wasActive = liveActiveRef.current;
    liveActiveRef.current = false;
    session.current += 1;
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    if (live.current) {
      setLiveActive(false);
      setStarting(false);
    }
    if (notifyHost && wasActive) {
      void getBridge().mocap.stopLive({ streamId: streamIdRef.current }).catch(() => {});
    }
  };

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      stopLiveStream(true);
    };
  }, []);

  // With the plug-in off the tab only offers 去开启: nothing is read.
  useEffect(() => {
    if (!enabled || p.hidden) return;
    getBridge()
      .services.read()
      .then(
        (records) => live.current && setOff(records.mocap.mode === 'off'),
        () => live.current && setOff(false),
      );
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
    void getBridge()
      .mocap.listSources()
      .then(
        (list) => {
          if (!live.current) return;
          setSources(list);
          setSelectedSourceId((prev) => (prev && list.some((s) => s.id === prev) ? prev : list[0]?.id ?? ''));
          setLoadingSources(false);
        },
        () => {
          if (live.current) setLoadingSources(false);
        },
      );
  };

  useEffect(() => {
    if (p.hidden || sourceMode !== 'live') {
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
    const md = navigator.mediaDevices;
    if (!md) {
      setLiveError(mocapReason('capture_unavailable'));
      return;
    }
    setStarting(true);
    let stream: MediaStream;
    try {
      if (selectedSourceId && md.getUserMedia) {
        const constraints = {
          audio: false,
          video: {
            mandatory: {
              chromeMediaSource: 'desktop',
              chromeMediaSourceId: selectedSourceId,
              maxWidth: 640,
              maxHeight: 480,
              maxFrameRate: 24,
            },
          },
        } as unknown as MediaStreamConstraints;
        stream = await md.getUserMedia(constraints);
      } else if (md.getDisplayMedia) {
        stream = await md.getDisplayMedia({ video: true, audio: false });
      } else {
        setLiveError(mocapReason('capture_unavailable'));
        return;
      }
    } catch (e) {
      if (mine()) setLiveError(mocapReason(e instanceof Error ? e.message : String(e)));
      return;
    } finally {
      if (mine()) setStarting(false);
    }
    if (!mine()) {
      for (const t of stream.getTracks()) t.stop();
      return;
    }
    const streamId = `live-${Date.now().toString(36)}-${s}`;
    streamIdRef.current = streamId;
    streamRef.current = stream;
    liveActiveRef.current = true;
    setLiveActive(true);
    for (const track of stream.getVideoTracks()) {
      track.addEventListener('ended', () => mine() && stopLiveStream(true), { once: true });
    }
    const videoEl = videoRef.current;
    if (videoEl) {
      videoEl.srcObject = stream;
      await Promise.resolve(videoEl.play?.()).catch(() => {});
    }

    let prevMs = performance.now();
    // Each send waits for a frame the video has not sent yet.
    const nextFrame = () => videoRef.current?.requestVideoFrameCallback(() => void pumpFrame());
    const pumpFrame = async () => {
      if (!mine()) return;
      const vid = videoRef.current;
      const canvas = (canvasRef.current ??= document.createElement('canvas'));
      const vw = vid && vid.videoWidth > 0 ? vid.videoWidth : 480;
      const vh = vid && vid.videoHeight > 0 ? vid.videoHeight : 270;
      const scale = vw > 512 ? 512 / vw : 1;
      canvas.width = Math.max(2, Math.round(vw * scale));
      canvas.height = Math.max(2, Math.round(vh * scale));
      const ctx2d = canvas.getContext('2d');
      if (ctx2d && vid) {
        ctx2d.drawImage(vid, 0, 0, canvas.width, canvas.height);
      }
      const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
      const comma = dataUrl.indexOf(',');
      const imageBase64 = comma >= 0 ? dataUrl.slice(comma + 1) : '';
      const nowMs = performance.now();
      const gapMs = nowMs - prevMs;
      const dt = Math.min(0.25, Math.max(0.016, gapMs / 1000));
      prevMs = nowMs;

      if (imageBase64) {
        try {
          const opts = liveOptsRef.current;
          const r = await getBridge().mocap.pushFrame({
            imageBase64,
            streamId,
            dt,
            includeHands: opts.includeHands,
            includeFace: opts.includeFace,
            animeStyle: opts.animeStyle,
          });
          if (!mine()) return;
          if (!r.ok) {
            if (r.reason === 'no_service') setOff(true);
            setLiveError(mocapReason(r.reason));
            stopLiveStream(true);
            return;
          }
          const frameMs = Math.max(1, performance.now() - nowMs);
          setLiveStats({
            fps: Math.round((1000 / Math.max(1, gapMs)) * 10) / 10,
            totalMs: Number(r.timingMs.total ?? frameMs),
            analyzeMs: Number(r.timingMs.analyze ?? 0),
            retargetMs: Number(r.timingMs.retarget ?? 0),
            detected: r.detected,
            detectedFace: r.detectedFace,
            faceControls: r.faceControls,
            delivered: r.delivered,
          });
        } catch (e) {
          if (mine()) {
            setLiveError(mocapReason(e instanceof Error ? e.message : String(e)));
            stopLiveStream(true);
          }
          return;
        }
      }
      if (mine()) nextFrame();
    };
    nextFrame();
  };

  const pickVideo = () => {
    void getBridge()
      .files.pickFile({ purpose: 'mocap_video' })
      .then(
        (picked) => {
          if (live.current && picked) setVideo(picked);
        },
        failed('选择视频文件', p.toast),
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
        (e: unknown) => mine() && setRun({ character, inputs, run: { phase: 'failed', reason: mocapReason(e instanceof Error ? e.message : String(e)) } }),
      );
  };

  const play = (id: string) =>
    void getBridge()
      .avatar.preview.playGenerated(id)
      .then((ok) => ok || p.toast('舞台预览未显示，无法播放', { severity: 'warning' }), failed('播放动捕片段', p.toast));

  if (!enabled) {
    return (
      <div className={styles.connect} data-mocap="plugin-off">
        <YellowKey label="去开启" icon="sync" onClick={() => navigate(switchRoute('motion_capture'))} />
      </div>
    );
  }
  if (off === null) return null;
  if (off) {
    return (
      <div className={styles.connect} data-mocap="off">
        <YellowKey label="去连接" icon="sync" onClick={() => navigate({ page: 'settings', group: 'services', item: 'svc_mocap' })} />
      </div>
    );
  }

  const busy = now.phase === 'busy';
  const file = sourceMode === 'file';
  const row = (id: string, title: string, desc: string | undefined, control: ReactNode, children?: ReactNode) => (
    <SRow id={id} title={title} desc={desc} className={`${rowStyles.row} ${styles.row}`} control={control}>
      {children}
    </SRow>
  );
  const toggle = (id: string, title: string, desc: string | undefined, on: boolean, set: (v: boolean) => void) =>
    row(id, title, desc, <Switch checked={on} label={title} disabled={file && busy} onChange={set} />);
  return (
    <div className={styles.pane} data-mocap="">
      <SecHead title="视频来源" />
      <div className={styles.rows} data-theme="dark">
        {row(
          'mocap_source',
          '来源',
          '跟屏幕上在放的视频，或读视频文件',
          <GameSeg variant="setting" label="视频来源" value={sourceMode} options={SOURCE_OPTIONS} disabled={busy || liveActive} onChange={(v) => setSourceMode(v as SourceMode)} />,
        )}
        {file
          ? row(
              'mocap_video',
              '视频文件',
              video ? video.displayName : '未选择视频',
              <Btn variant="secondary" disabled={busy} onClick={pickVideo}>
                选择视频…
              </Btn>,
            )
          : row(
              'mocap_screen',
              '共享画面',
              '选择一块屏幕或一个网页窗口',
              <Btn variant="secondary" disabled={liveActive || loadingSources} onClick={refreshSources}>
                {loadingSources ? '刷新中' : '刷新画面'}
              </Btn>,
              sources.length > 0 && (
                <div className={styles.sources} role="listbox" aria-label="可共享的屏幕与窗口">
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
                          disabledReason="实时跟跳中不可切换画面"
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
      <SecHead title="识别" />
      <div className={styles.rows} data-theme="dark">
        {toggle('mocap_hands', '3D 手指', '识别手指动作，慢一些', includeHands, setIncludeHands)}
        {!file && toggle('mocap_face', '表情与眼神', '跟着视频里的人做表情、看方向', includeFace, setIncludeFace)}
        {toggle('mocap_anime', '二次元修正', '按二次元角色的身形修正动作', animeStyle, setAnimeStyle)}
        {file &&
          row(
            'mocap_engine',
            '识别方式',
            '高精度要连接显卡服务',
            <GameSeg variant="setting" label="识别方式" value={engine} options={ENGINE_OPTIONS} disabled={busy} onChange={(v) => setEngine(v as MocapEngine)} />,
          )}
      </div>

      {!file ? (
        <>
          <video ref={videoRef} className={styles.preview} hidden={!liveActive} muted playsInline aria-label="实时共享画面预览" />
          <div className={styles.keys}>
            {liveActive ? (
              <WhiteCapsule label="停止跟跳" icon="stop" size="lg" onClick={() => stopLiveStream(true)} />
            ) : (
              <Btn variant="primary" icon="bolt" loading={starting} disabled={livePose === false} disabledReason="当前渲染器不支持实时跟跳" onClick={() => void startLive()}>
                开始实时跟跳
              </Btn>
            )}
          </div>
          {liveStats && (
            <div role="status" aria-label="实时动捕状态">
              <DarkRow
                mark="ok"
                title={`${liveStats.fps.toFixed(1)} FPS │ 延迟 ${Math.round(liveStats.totalMs)} ms`}
                sub={`${liveStats.detected ? '人体已锁定' : '搜索人体中'} │ ${liveStats.detectedFace ? `面部 ${liveStats.faceControls} 控` : '未见正脸'} │ ${liveStats.delivered ? '桌面同步中' : '仅后台分析'}`}
              />
            </div>
          )}
          {liveError && (
            <div role="alert">
              <DarkRow mark="warn" title="实时跟跳已停止" sub={liveError} />
            </div>
          )}
        </>
      ) : (
        <>
          {busy ? (
            <LoadBar fraction={0} name="提取动捕" indeterminate />
          ) : now.phase === 'done' ? (
            <div className={styles.done} role="group" aria-label="提取的动作">
              <DarkRow
                mark="ok"
                title={`${now.clip.seconds.toFixed(1)} 秒 │ ${now.clip.engine}`}
                sub={`自碰撞 ${now.clip.quality.self_collision_frames ?? 0} │ 指畸变 ${Number(now.clip.quality.finger_lateral_max_deg ?? 0).toFixed(1)}°`}
              />
              <div className={styles.keys}>
                <WhiteCapsule label="播放" icon="play" tone="accent" size="lg" onClick={() => play(now.clip.id)} />
                <WhiteCapsule label="再提取" icon="refresh" size="lg" disabled={!canCapture} onClick={capture} />
              </div>
            </div>
          ) : (
            <div className={styles.keys}>
              <Btn variant="primary" disabled={!canCapture} disabledReason="请先选择视频" onClick={capture}>
                开始提取
              </Btn>
            </div>
          )}
          {now.phase === 'failed' && (
            <div role="alert">
              <DarkRow mark="warn" title="没有提取出来" sub={now.reason} />
            </div>
          )}
        </>
      )}
    </div>
  );
}
