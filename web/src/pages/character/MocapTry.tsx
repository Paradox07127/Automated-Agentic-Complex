// 角色页 动作 →「动捕」: pick a local video, run the external mocap service + V3 anime retarget, and preview on stage.
import { useEffect, useRef, useState } from 'react';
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
import { Btn, Field, Switch } from '../../ui';
import { DarkRow, GameSeg, LoadBar, WhiteCapsule, YellowKey } from '../../ui/game';
import { failed } from './operatorScene';
import styles from './MocapTry.module.css';

export interface MocapTryProps {
  /** The character the page shows; a clip made for another one is dropped. */
  character: string;
  toast: Toast;
}

type SourceMode = 'live' | 'file' | 'url';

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
  { value: 'url', label: '网页链接' },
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
  if (reason === 'invalid_url') return '请输入有效的视频或网页链接';
  if (reason === 'url_blocked') return '该地址无法访问';
  if (reason === 'yt_dlp_required') return '该网页链接需要本机安装 yt-dlp 解析后才可抓取';
  if (reason === 'ffmpeg_missing') return '未检测到 ffmpeg，暂不可裁剪网页视频';
  if (reason === 'video_download_failed') return '未能下载或读取该链接中的视频流';
  if (reason === 'capture_unavailable') return '未能获取屏幕或窗口画面';
  if (reason === 'retarget_failed') return '提取的动作未能套用至当前角色';
  if (reason === 'plugin_off') return '请先在设置中开启视频动捕';
  return `提取失败：${reason}`;
}

export function MocapTry(p: MocapTryProps) {
  const [off, setOff] = useState<boolean | null>(null);
  const [sourceMode, setSourceMode] = useState<SourceMode>('live');
  const [video, setVideo] = useState<PickedHandle | null>(null);
  const [videoUrl, setVideoUrl] = useState('');
  const [engine, setEngine] = useState<MocapEngine>('auto');
  const [includeHands, setIncludeHands] = useState(true);
  const [includeFace, setIncludeFace] = useState(true);
  const [animeStyle, setAnimeStyle] = useState(true);
  const [run, setRun] = useState<{ character: string; run: Run }>({ character: p.character, run: { phase: 'idle' } });
  const [sources, setSources] = useState<MocapScreenSource[]>([]);
  const [selectedSourceId, setSelectedSourceId] = useState<string>('');
  const [loadingSources, setLoadingSources] = useState(false);
  const [liveActive, setLiveActive] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveStats, setLiveStats] = useState<LiveStats | null>(null);
  const live = useRef(true);
  const asked = useRef(0);
  const streamRef = useRef<MediaStream | null>(null);
  const liveActiveRef = useRef(false);
  const streamIdRef = useRef('live-1');
  const timerRef = useRef<number | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const liveOptsRef = useRef({ includeHands: true, includeFace: true, animeStyle: true });
  liveOptsRef.current = { includeHands, includeFace, animeStyle };
  const enabled = usePlugins().motion_capture;

  const stopLiveStream = (notifyHost = true) => {
    const wasActive = liveActiveRef.current;
    liveActiveRef.current = false;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    if (live.current) {
      setLiveActive(false);
    }
    if (notifyHost && wasActive) {
      void getBridge().mocap.stopLive({ streamId: streamIdRef.current }).catch(() => {});
    }
  };

  useEffect(() => {
    live.current = true;
    getBridge()
      .services.read()
      .then(
        (records) => live.current && setOff(records.mocap.mode === 'off'),
        () => live.current && setOff(false),
      );
    return () => {
      live.current = false;
      stopLiveStream(true);
    };
  }, []);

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
    if (enabled && off === false && sourceMode === 'live') {
      refreshSources();
    } else if (sourceMode !== 'live') {
      stopLiveStream(true);
    }
  }, [enabled, off, sourceMode]);

  const now = run.character === p.character ? run.run : ({ phase: 'idle' } as const);
  const canCapture = sourceMode === 'file' ? Boolean(video) : sourceMode === 'url' ? Boolean(videoUrl.trim()) : true;

  const startLive = async () => {
    if (liveActiveRef.current) {
      stopLiveStream(true);
      return;
    }
    setLiveError(null);
    setLiveStats(null);
    const md = navigator.mediaDevices;
    if (!md) {
      setLiveError(mocapReason('capture_unavailable'));
      return;
    }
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
      setLiveError(mocapReason(e instanceof Error ? e.message : String(e)));
      return;
    }
    if (!live.current) {
      for (const t of stream.getTracks()) t.stop();
      return;
    }
    streamIdRef.current = `live-${Date.now().toString(36)}`;
    streamRef.current = stream;
    liveActiveRef.current = true;
    setLiveActive(true);
    for (const track of stream.getVideoTracks()) {
      track.addEventListener('ended', () => stopLiveStream(true), { once: true });
    }
    const videoEl = videoRef.current;
    if (videoEl) {
      videoEl.srcObject = stream;
      await Promise.resolve(videoEl.play?.()).catch(() => {});
    }

    let prevMs = performance.now();
    const pumpFrame = async () => {
      if (!live.current || !liveActiveRef.current) return;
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
      const dt = Math.min(0.25, Math.max(0.016, (nowMs - prevMs) / 1000));
      prevMs = nowMs;

      if (imageBase64) {
        try {
          const opts = liveOptsRef.current;
          const r = await getBridge().mocap.pushFrame({
            imageBase64,
            streamId: streamIdRef.current,
            dt,
            includeHands: opts.includeHands,
            includeFace: opts.includeFace,
            animeStyle: opts.animeStyle,
          });
          if (!live.current || !liveActiveRef.current) return;
          if (!r.ok) {
            if (r.reason === 'no_service') setOff(true);
            setLiveError(mocapReason(r.reason));
            stopLiveStream(true);
            return;
          }
          const frameMs = Math.max(1, performance.now() - nowMs);
          setLiveStats({
            fps: Math.round((1000 / frameMs) * 10) / 10,
            totalMs: Number(r.timingMs.total ?? frameMs),
            analyzeMs: Number(r.timingMs.analyze ?? 0),
            retargetMs: Number(r.timingMs.retarget ?? 0),
            detected: r.detected,
            detectedFace: r.detectedFace,
            faceControls: r.faceControls,
            delivered: r.delivered,
          });
        } catch (e) {
          if (live.current && liveActiveRef.current) {
            setLiveError(mocapReason(e instanceof Error ? e.message : String(e)));
            stopLiveStream(true);
          }
          return;
        }
      }
      if (live.current && liveActiveRef.current) {
        timerRef.current = window.setTimeout(() => void pumpFrame(), 8);
      }
    };
    void pumpFrame();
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
    setRun({ character, run: { phase: 'busy' } });
    const opts: MocapCaptureOptions = {
      ...(sourceMode === 'file' ? { handle: video!.handle } : { url: videoUrl.trim() }),
      engine,
      includeHands,
      includeFace,
      animeStyle,
      maxSeconds: 15,
    };
    getBridge()
      .mocap.captureVideo(opts)
      .then(
        (r) => {
          if (!mine()) return;
          if (!r.ok && r.reason === 'no_service') setOff(true);
          setRun({ character, run: r.ok ? { phase: 'done', clip: r } : { phase: 'failed', reason: mocapReason(r.reason) } });
        },
        (e: unknown) => mine() && setRun({ character, run: { phase: 'failed', reason: mocapReason(e instanceof Error ? e.message : String(e)) } }),
      );
  };

  const play = (id: string) => void getBridge().avatar.preview.playGenerated(id).catch(failed('播放动捕片段', p.toast));

  if (!enabled) {
    return (
      <div className={styles.connect} data-mocap="plugin-off">
        <YellowKey label="去开启" icon="sync" micro="Motion capture" onClick={() => navigate({ page: 'settings', group: 'perm', item: 'plugins.motion_capture' })} />
      </div>
    );
  }
  if (off === null) return null;
  if (off) {
    return (
      <div className={styles.connect} data-mocap="off">
        <YellowKey label="去连接" icon="sync" micro="Mocap service" onClick={() => navigate({ page: 'settings', group: 'services', item: 'svc_mocap' })} />
      </div>
    );
  }

  const busy = now.phase === 'busy';
  return (
    <div className={styles.pane} data-mocap="">
      <div className={styles.row}>
        <span className={styles.label}>视频来源</span>
        <GameSeg
          variant="setting"
          label="视频来源"
          value={sourceMode}
          options={SOURCE_OPTIONS}
          disabled={busy || liveActive}
          onChange={(v) => setSourceMode(v as SourceMode)}
        />
      </div>

      {sourceMode === 'live' ? (
        <>
          <div className={styles.row}>
            <span className={styles.label}>选择共享画面（屏幕或网页窗口）</span>
            <Btn disabled={liveActive || loadingSources} onClick={refreshSources}>
              {loadingSources ? '刷新中' : '刷新画面'}
            </Btn>
          </div>
          {sources.length > 0 && (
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
          )}
          <div className={styles.toggles}>
            <Switch size="compact" checked={includeHands} label="3D 手指" onChange={setIncludeHands} />
            <Switch size="compact" checked={includeFace} label="表情与眼神" onChange={setIncludeFace} />
            <Switch size="compact" checked={animeStyle} label="二次元修正" onChange={setAnimeStyle} />
          </div>
          <video ref={videoRef} className={styles.preview} hidden={!liveActive} muted playsInline aria-label="实时共享画面预览" />
          <div className={styles.keys}>
            {liveActive ? (
              <WhiteCapsule label="停止跟跳" icon="stop" size="lg" onClick={() => stopLiveStream(true)} />
            ) : (
              <YellowKey label="开始实时跟跳" icon="bolt" micro="Live 1:1" onClick={() => void startLive()} />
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
          {sourceMode === 'file' ? (
            <div className={styles.row}>
              <span className={styles.file}>{video ? video.displayName : '未选择视频'}</span>
              <Btn disabled={busy} onClick={pickVideo}>
                选择视频
              </Btn>
            </div>
          ) : (
            <div className={styles.row}>
              <Field label="网页或视频链接" placeholder="输入直链或网页视频地址" value={videoUrl} disabled={busy} spellCheck={false} onChange={setVideoUrl} />
            </div>
          )}
          <div className={styles.row}>
            <span className={styles.label}>推理引擎</span>
            <GameSeg variant="setting" label="动捕推理引擎" value={engine} options={ENGINE_OPTIONS} disabled={busy} onChange={(v) => setEngine(v as MocapEngine)} />
          </div>
          <div className={styles.toggles}>
            <Switch size="compact" checked={includeHands} label="3D 手指" disabled={busy} onChange={setIncludeHands} />
            <Switch size="compact" checked={includeFace} label="表情与眼神" disabled={busy} onChange={setIncludeFace} />
            <Switch size="compact" checked={animeStyle} label="二次元修正" disabled={busy} onChange={setAnimeStyle} />
          </div>
          {busy ? (
            <LoadBar fraction={0} name="提取动捕" indeterminate />
          ) : now.phase === 'done' ? (
            <div className={styles.done} role="group" aria-label="提取的动作">
              <DarkRow
                mark="ok"
                title={`${now.clip.seconds.toFixed(1)} 秒 │ ${now.clip.engine}`}
                sub={`面部 ${now.clip.faceFrames} 帧 │ 自碰撞 ${now.clip.quality.self_collision_frames ?? 0} │ 指畸变 ${Number(now.clip.quality.finger_lateral_max_deg ?? 0).toFixed(1)}°`}
              />
              <div className={styles.keys}>
                <WhiteCapsule label="播放" icon="play" tone="accent" size="lg" onClick={() => play(now.clip.id)} />
                <WhiteCapsule label="再提取" icon="refresh" size="lg" disabled={!canCapture} onClick={capture} />
              </div>
            </div>
          ) : (
            <div className={styles.keys}>
              <YellowKey label="开始提取" icon="bolt" micro="Capture" disabled={!canCapture} onClick={capture} />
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
