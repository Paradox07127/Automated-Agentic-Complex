// 角色页 动作 →「动捕」: pick a local video, run the external mocap service + V3 anime retarget, and preview on stage.
import { useEffect, useRef, useState } from 'react';
import { getBridge, type MocapCaptureResult, type MocapEngine, type PickedHandle } from '../../bridge';
import type { Toast } from '../../features/character/feedback';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { Btn, Switch } from '../../ui';
import { DarkRow, GameSeg, LoadBar, WhiteCapsule, YellowKey } from '../../ui/game';
import { failed } from './operatorScene';
import styles from './MocapTry.module.css';

export interface MocapTryProps {
  /** The character the page shows; a clip made for another one is dropped. */
  character: string;
  toast: Toast;
}

type Run =
  | { phase: 'idle' }
  | { phase: 'busy' }
  | { phase: 'done'; clip: Extract<MocapCaptureResult, { ok: true }> }
  | { phase: 'failed'; reason: string };

const ENGINE_OPTIONS: Array<{ value: MocapEngine; label: string }> = [
  { value: 'auto', label: '自动' },
  { value: 'instant', label: '本机极速' },
  { value: 'gemx_fah', label: '高精度 GPU' },
];

export function mocapReason(reason: string): string {
  if (reason === 'no_service') return '后台未连接动捕服务';
  if (reason === 'offline') return '后台服务未连通';
  if (reason === 'invalid_handle') return '请重新选择视频文件';
  if (reason === 'retarget_failed') return '提取的动作未能套用至当前角色';
  if (reason === 'plugin_off') return '请先在设置中开启视频动捕';
  return `提取失败：${reason}`;
}

export function MocapTry(p: MocapTryProps) {
  const [off, setOff] = useState<boolean | null>(null);
  const [video, setVideo] = useState<PickedHandle | null>(null);
  const [engine, setEngine] = useState<MocapEngine>('auto');
  const [includeHands, setIncludeHands] = useState(true);
  const [includeFace, setIncludeFace] = useState(true);
  const [animeStyle, setAnimeStyle] = useState(true);
  const [run, setRun] = useState<{ character: string; run: Run }>({ character: p.character, run: { phase: 'idle' } });
  const live = useRef(true);
  const asked = useRef(0);
  const enabled = usePlugins().motion_capture;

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
    };
  }, []);

  const now = run.character === p.character ? run.run : ({ phase: 'idle' } as const);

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
    if (!video) return;
    const character = p.character;
    const k = ++asked.current;
    const mine = () => live.current && k === asked.current;
    setRun({ character, run: { phase: 'busy' } });
    getBridge()
      .mocap.captureVideo({ handle: video.handle, engine, includeHands, includeFace, animeStyle, maxSeconds: 15 })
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
        <span className={styles.file}>{video ? video.displayName : '未选择视频'}</span>
        <Btn disabled={busy} onClick={pickVideo}>
          选择视频
        </Btn>
      </div>
      <div className={styles.row}>
        <span className={styles.label}>推理引擎</span>
        <GameSeg variant="setting" label="动捕推理引擎" value={engine} options={ENGINE_OPTIONS} disabled={busy} onChange={(v) => setEngine(v as MocapEngine)} />
      </div>
      <div className={styles.toggles}>
        <Switch checked={includeHands} label="3D 手指" disabled={busy} onChange={setIncludeHands} />
        <Switch checked={includeFace} label="表情与眼神" disabled={busy} onChange={setIncludeFace} />
        <Switch checked={animeStyle} label="二次元修正" disabled={busy} onChange={setAnimeStyle} />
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
            <WhiteCapsule label="再提取" icon="refresh" size="lg" disabled={!video} onClick={capture} />
          </div>
        </div>
      ) : (
        <div className={styles.keys}>
          <YellowKey label="开始提取" icon="bolt" micro="Capture" disabled={!video} onClick={capture} />
        </div>
      )}
      {now.phase === 'failed' && (
        <div role="alert">
          <DarkRow mark="warn" title="没有提取出来" sub={now.reason} />
        </div>
      )}
    </div>
  );
}
