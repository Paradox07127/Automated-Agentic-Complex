import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  getBridge,
  type MocapPicture,
  type MocapScreenSource,
} from '../../bridge';
import { bridgeFailure, failureLine, shellReason } from '../../domain/errorText';
import { FixActions } from '../../features/fix';
import { toast } from '../../shell/toast';
import i18next from '../../i18n';
import { useDevMode } from '../../shell/devMode';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { herMotionReason, keepHerMotion, readHerMotions } from './api';
import { useMocapVideo } from './mocapVideo';
import { MocapView } from './MocapView';
import { playMotion } from './operatorScene';
import { readMocap, saveMocap, testMocap, type MocapSource } from '../settings/api';
import { readServiceSetup } from '../settings/groups/Components';
import { offReason, switchRoute } from '../../shell/switches';
import { Btn, RadioDotGroup, ReadIssue, SecHead, Skel, SRow, Switch, useTip } from '../../ui';
import { DarkRow, GameSeg, LoadBar, PowerState } from '../../ui/game';
import rowStyles from '../../ui/PaneRow.module.css';
import styles from './MocapTry.module.css';

interface MocapTryProps {
  /** The character the page shows; a clip made for another one is dropped. */
  character: string;
  /** Shows a kept clip among her motions. */
  onShow: (m: { id: string; prompt: string }) => void;
}

interface LiveStats {
  fps: number;
  totalMs: number;
  detected: boolean;
  legs: boolean;
  detectedFace: boolean;
  faceControls: number;
  delivered: boolean;
}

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
  'no_person',
  'permission_denied',
  'weights_missing',
  'http_401',
  'http_403',
] as const;
const known = (reason: string): reason is (typeof REASONS)[number] => (REASONS as readonly string[]).includes(reason);

/** `reason` in words; one it has no words for reads as `other`. */
const mocapReason = (reason: string, other: 'other' | 'unreachable' = 'other') =>
  reason === 'character_changed' ? failureLine({ code: reason }) : i18next.t(`mmd:mocap.reason.${known(reason) ? reason : other}`);

// agentd's ALLOWED_VIDEO_EXTS; it reads a name without an extension as an MP4.
const VIDEO_EXTS = ['mp4', 'mov', 'webm', 'mkv', 'avi'];
const videoTypeOk = (name: string) => {
  const dot = name.lastIndexOf('.');
  return dot <= 0 || VIDEO_EXTS.includes(name.slice(dot + 1).toLowerCase());
};

// agentd's MAX_VIDEO_BYTES (agent/agentd/mocap/service.py).
const MAX_VIDEO_MB = 256;

const errorReason = (e: unknown, other?: 'unreachable') => mocapReason(bridgeFailure(e).code ?? '', other);

const failed = (key: 'pickFailed' | 'playFailed' | 'saveFailed') => (e: unknown) => {
  toast(i18next.t(`mmd:mocap.${key}`, { reason: shellReason(e) }), { severity: 'danger' });
};

const SERVICES_KEY = ['mmd', 'services'];
const OPTIONS_KEY = ['mmd', 'mocap-options'];

/** One screen or window to follow; `locked`: why another cannot be picked now. */
function SourceCard({ source: src, selected, locked, onPick }: { source: MocapScreenSource; selected: boolean; locked: string | undefined; onPick: () => void }) {
  const card = useRef<HTMLButtonElement>(null);
  const reason = useTip(card, locked);
  return (
    <>
      <button
        ref={card}
        type="button"
        role="radio"
        className={styles.source}
        aria-checked={selected}
        aria-disabled={locked != null || undefined}
        tabIndex={selected ? 0 : -1}
        title={locked == null ? src.name : undefined}
        {...reason.hover}
        {...reason.focus}
        onClick={() => locked == null && onPick()}
      >
        <span className={styles.thumb}>{src.thumbnailDataUrl && <img src={src.thumbnailDataUrl} alt="" />}</span>
        <span className={styles.name}>{src.name}</span>
        {selected && <i className={styles.tick} aria-hidden="true" />}
      </button>
      {reason.tip}
    </>
  );
}

export function MocapTry(p: MocapTryProps) {
  const { t } = useTranslation(['mmd', 'common', 'features', 'plugins', 'character', 'settings', 'settingsGroups']);
  const { mode: sourceMode, video, made } = useMocapVideo();
  const [sources, setSources] = useState<MocapScreenSource[] | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [selectedSourceId, setSelectedSourceId] = useState('');
  const [loadingSources, setLoadingSources] = useState(false);
  const [starting, setStarting] = useState(false);
  const [liveActive, setLiveActive] = useState(false);
  /** Why nothing can be followed, or what ended the follow that `began`. */
  const [fault, setFault] = useState<{ code: string; began: boolean } | null>(null);
  /** Why the shell offers no picture (she is hidden, 免打扰 is on), null when it does; undefined until it told. */
  const [away, setAway] = useState<'hidden' | 'quiet' | null>();
  const [liveStats, setLiveStats] = useState<LiveStats | null>(null);
  const [picture, setPicture] = useState<MocapPicture | null>(null);
  // The stream id of the follow the shell was told of and not yet of its end; the loop of an ended one stops when it is another.
  const stream = useRef<string | null>(null);
  const enabled = usePlugins().motion_capture;
  const dev = useDevMode();

  const stopLiveStream = (reportError = false) => {
    const streamId = stream.current;
    stream.current = null;
    setPicture(null);
    setLiveActive(false);
    setStarting(false);
    setLiveStats(null);
    if (streamId)
      void getBridge()
        .mocap.stopLive({ streamId })
        .catch((e: unknown) => {
          if (reportError) toast(t('mocap.stopFailed', { reason: errorReason(e) }), { severity: 'danger' });
        });
  };

  const qc = useQueryClient();
  // With the plug-in off its controls show disabled beside 去开启: nothing is read.
  const services = useQuery({
    queryKey: SERVICES_KEY,
    enabled,
    gcTime: 0,
    // 应用内置 may have no version for this computer: 前往连接 cannot lead to an install.
    queryFn: () => readServiceSetup('mocap'),
  });
  const off = services.data?.off ?? null;
  const ready = enabled && off === false;
  const optionsRead = useQuery({ queryKey: OPTIONS_KEY, enabled: ready, gcTime: 0, queryFn: readMocap });
  const options = optionsRead.data;
  const choosing = ready && sourceMode === 'live';
  const noService = () => qc.setQueryData<Awaited<ReturnType<typeof readServiceSetup>>>(SERVICES_KEY, (s) => s && { ...s, off: true });
  // A health check can start the built-in service. Only the current setup on the open tab needs one.
  const health = useQuery({
    queryKey: ['mmd', 'mocap-health', services.dataUpdatedAt],
    enabled: ready && !services.isFetching && (away === null || (away === 'quiet' && !choosing)),
    gcTime: 0,
    staleTime: Infinity,
    queryFn: testMocap,
  });

  useEffect(() => () => stopLiveStream(), [p.character]);

  useEffect(() => {
    const held = useMocapVideo.getState().made;
    if (held?.run.phase !== 'done') return;
    const { clip } = held.run;
    // 生成 may have renamed, unkept or deleted it meanwhile; a list that cannot be read leaves it as it was.
    void readHerMotions().then(({ rows }) => {
      if (useMocapVideo.getState().made !== held) return;
      const row = rows.find((m) => m.id === clip.id);
      useMocapVideo.setState({ made: row ? { ...held, run: { phase: 'done', clip: { ...clip, title: row.title }, kept: row.kept } } : null });
    }, () => {});
  }, []);

  useEffect(() => {
    if (!ready) return;
    const off = getBridge().desktop.onState((s) => setAway(s.hidden ? 'hidden' : s.quiet ? 'quiet' : null));
    return () => (off(), setAway(undefined));
  }, [ready]);
  useEffect(() => {
    if (choosing && away !== null) {
      setSources(null);
      setLoadingSources(false);
      return;
    }
    setFault(null);
    if (!choosing) {
      stopLiveStream();
      setSources(null);
      setLoadingSources(false);
      return;
    }
    let current = true;
    setLoadingSources(true);
    void getBridge()
      .mocap.listSources()
      .then(
        (list) => {
          if (!current) return;
          setSources(list);
          setSelectedSourceId((prev) => (list.some((s) => s.id === prev) ? prev : list[0]?.id ?? ''));
          setLoadingSources(false);
        },
        (e: unknown) => {
          if (!current) return;
          setSources(null);
          setLoadingSources(false);
          setFault({ code: bridgeFailure(e).code ?? '', began: false });
        },
      );
    return () => { current = false; };
  }, [choosing, away, refresh]);

  // Until the settings are read again, a clip made earlier shows.
  const now = made?.character === p.character && made.handle === video?.handle && (!options || made.hands === options.include_hands) ? made.run : ({ phase: 'idle' } as const);

  const startLive = async () => {
    const streamId = crypto.randomUUID();
    const mine = () => stream.current === streamId;
    stream.current = streamId;
    setFault(null);
    setStarting(true);
    let began = false;
    try {
      const opened = await getBridge().mocap.startLive({ streamId, sourceId: selectedSourceId });
      if (!mine()) return;
      if (!opened.ok) {
        setFault({ code: opened.reason ?? 'capture_unavailable', began });
        return stopLiveStream();
      }
      began = true;
      setLiveActive(true);
      setStarting(false);
      while (mine()) {
        const result = await getBridge().mocap.pushFrame({ streamId });
        if (!mine()) return;
        if (!result.ok) {
          if (result.reason === 'no_service') noService();
          setFault({ code: result.reason, began });
          return stopLiveStream();
        }
        if (result.picture) setPicture(result.picture);
        // A picture read again within the same frame comes with dt 0: it keeps the rate shown.
        // Whole milliseconds, as the status shows them: readings it would show the same leave the page undrawn.
        setLiveStats((prev) => {
          const next: LiveStats = {
            fps: result.dt > 0 ? Math.round(10 / result.dt) / 10 : (prev?.fps ?? 0),
            totalMs: Math.max(1, Math.round(result.latencyMs)),
            detected: result.detected,
            legs: result.legs,
            detectedFace: result.detectedFace,
            faceControls: result.faceControls,
            delivered: result.delivered,
          };
          return prev && (Object.keys(next) as (keyof LiveStats)[]).every((k) => prev[k] === next[k]) ? prev : next;
        });
        // A hidden page draws no frame: each picture then waits for the one before it alone.
        if (!document.hidden)
          await new Promise((resolve) => {
            requestAnimationFrame(resolve);
            setTimeout(resolve, 1000);
          });
      }
    } catch (e) {
      if (mine()) {
        setFault({ code: bridgeFailure(e).code ?? '', began });
        stopLiveStream();
      }
    }
  };

  const pickVideo = () => {
    void getBridge()
      .files.pickFile({ purpose: 'mocap_video' })
      .then(
        (picked) => {
          if (!picked) return;
          // A size the shell could not read is left for the service to judge.
          const bad = !videoTypeOk(picked.displayName)
            ? mocapReason('unsupported_video_format')
            : picked.size === 0
              ? t('mocap.videoEmpty')
              : (picked.size ?? 0) > MAX_VIDEO_MB * 1024 * 1024 && t('mocap.videoTooLarge', { limit: MAX_VIDEO_MB });
          if (bad) toast(t('mocap.pickFailed', { reason: bad }), { severity: 'danger' });
          else useMocapVideo.setState({ video: picked });
        },
        failed('pickFailed'),
      );
  };

  const capture = () => {
    const { handle, displayName } = video!;
    const started = { character: p.character, handle, hands: options?.include_hands, run: { phase: 'busy' as const } };
    const end = (run: NonNullable<typeof made>['run']) => useMocapVideo.setState((s) => (s.made === started ? { made: { ...started, run } } : s));
    useMocapVideo.setState({ made: started });
    getBridge()
      .mocap.captureVideo({ handle, maxSeconds: 15 })
      .then(
        (r) => {
          if (!r.ok && r.reason === 'no_service' && useMocapVideo.getState().made === started) noService();
          // The title agentd gives it: the file's name without its extension.
          end(r.ok ? { phase: 'done', clip: { id: r.id, seconds: r.seconds, title: displayName.replace(/(?<=.)\.[^.]+$/, '') }, kept: false } : { phase: 'failed', reason: mocapReason(r.reason) });
        },
        (e: unknown) => end({ phase: 'failed', reason: errorReason(e) }),
      );
  };

  const play = (id: string) =>
    void playMotion(id, toast).catch(failed('playFailed'));

  const keep = (id: string, kept: boolean) =>
    void keepHerMotion(id, kept).then(
      () => useMocapVideo.setState(({ made: m }) => (m?.run.phase === 'done' && m.run.clip.id === id ? { made: { ...m, run: { ...m.run, kept } } } : {})),
      (e: unknown) => toast(t(kept ? 'mocap.keepFailed' : 'character:herMotions.failed.unkeep', { reason: herMotionReason(e) }), { severity: 'danger' }),
    );

  // Shown at once and saved; a run under way follows it from its next picture.
  const setOption = (key: 'include_hands' | 'include_face') => (on: boolean) => {
    const show = (v: boolean) => qc.setQueryData<MocapSource>(OPTIONS_KEY, (o) => o && { ...o, [key]: v });
    show(on);
    void saveMocap({ [key]: on }).catch((e: unknown) => {
      show(!on);
      failed('saveFailed')(e);
    });
  };

  const pluginOff = enabled ? null : offReason('motion_capture');
  if (!pluginOff) {
    if (off === null)
      return (
        <>
          <ReadIssue q={services} what={t('reads.mocap')} />
          {services.isError && <Skel rows={4} still />}
        </>
      );
    if (off) {
      return (
        <PowerState state="unlinked" mode="block" title={t('plugins:motion_capture')} reason={t(services.data?.unpublished ? 'mocap.noServiceUnpublished' : 'mocap.noService')} action={{ label: t('mocap.connect'), onClick: () => navigate({ page: 'features', item: 'svc_mocap' }) }}>
          {null}
        </PowerState>
      );
    }
  }

  const busy = now.phase === 'busy';
  const file = sourceMode === 'file';
  const following = liveActive || starting;
  const held = pluginOff ?? (busy ? t('mocap.extracting') : following ? t('mocap.lockedSource') : undefined);
  const cut = !ready ? null : health.isError ? errorReason(health.error, 'unreachable')
    : health.data?.ok === false ? mocapReason(health.data.reason ?? '', 'unreachable') : null;
  const awayWhy = away ? t(`settingsGroups:watch.why.${away}`) : null;
  const faulty = fault && mocapReason(fault.code), denied = fault?.code === 'permission_denied';
  const noFaceModel = health.data?.face_ready === false;
  const row = (id: string, title: string, desc: string | undefined, control: ReactNode, children?: ReactNode) => (
    <SRow tone="dark" id={id} title={title} desc={desc} className={`${rowStyles.row} ${styles.row}`} control={control}>
      {children}
    </SRow>
  );
  const toggle = (id: string, title: string, desc: string, key: 'include_hands' | 'include_face') =>
    row(id, title, desc, <Switch checked={options?.[key] ?? true} label={title} disabled={options == null || pluginOff != null || (file && busy)} disabledReason={busy ? held : pluginOff ?? undefined} onChange={setOption(key)} />);
  const live = (
    <>
      {liveActive && picture && <MocapView picture={picture} className={styles.preview} label={t('mocap.previewAria')} />}
      <div className={liveActive ? styles.keys : `${styles.keys} ${styles.start}`}>
        {liveActive ? (
          <Btn size="deck" icon="stop" onClick={() => stopLiveStream(true)}>
            {t('mocap.stopLive')}
          </Btn>
        ) : (
          <Btn variant={pluginOff ? 'secondary' : 'primary'} tail="bolt" loading={starting} disabled={pluginOff != null || cut != null || awayWhy != null || loadingSources || !sources?.length} disabledReason={pluginOff ?? cut ?? awayWhy ?? (loadingSources ? t('mocap.refreshing') : faulty ?? t('mocap.noSources'))} onClick={() => void startLive()}>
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
            mark={liveStats.detected ? 'ok' : 'new'}
            title={<span className={styles.whole}>{t(liveStats.detected ? 'mocap.bodyLocked' : 'mocap.bodySearching')}</span>}
            sub={<span className={styles.whole}>{[...(liveStats.detected && !liveStats.legs ? [t('mocap.noLegs')] : []), noFaceModel ? t('mocap.noFaceModel') : t(liveStats.detectedFace ? 'mocap.faceFound' : 'mocap.noFace'), t(liveStats.delivered ? 'mocap.deskSync' : 'mocap.analyzeOnly')].join(' │ ')}</span>}
          />
          {dev && <DarkRow mark="ok" title={t('mocap.statsTitle', { fps: liveStats.fps.toFixed(1), ms: liveStats.totalMs })} sub={t('mocap.faceControls', { n: liveStats.faceControls })} />}
        </div>
      )}
      {fault && !denied && (
        <div role="alert">
          <DarkRow mark="warn" {...(fault.began ? { title: t('mocap.liveStopped'), sub: <span className={styles.whole}>{faulty}</span> } : { title: <span className={styles.whole}>{faulty}</span> })} />
        </div>
      )}
    </>
  );
  return (
    <div className={styles.pane} data-mocap="">
      {pluginOff && (
        <PowerState state="off" mode="block" title={t('plugins:motion_capture')} reason={pluginOff} action={{ label: t('mocap.turnOn'), onClick: () => navigate(switchRoute('motion_capture')) }}>
          {null}
        </PowerState>
      )}
      {cut && (
        <PowerState state="unlinked" mode="block" title={t('plugins:motion_capture')} reason={t('mocap.unreachableNow', { reason: cut })} action={{ label: t('mocap.connect'), onClick: () => navigate({ page: 'features', item: 'svc_mocap' }) }}>
          {null}
        </PowerState>
      )}
      {!file && denied && (
        <PowerState state="off" mode="block" title={t('settings:perms.screenRecording.label')} reason={faulty} more={<FixActions code="permission_denied" />}>
          {null}
        </PowerState>
      )}
      {liveActive && live}
      <SecHead title={t('mocap.sourceHead')} />
      <div className={`${rowStyles.stack} ${styles.rows}`}>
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
            disabled={held !== undefined}
            disabledReason={held}
            onChange={(v) => useMocapVideo.setState({ mode: v as 'live' | 'file' })}
          />,
        )}
        {file
          ? row(
              'mocap_video',
              t('mocap.video'),
              video ? video.displayName : t('mocap.noVideo'),
              <Btn size="sm" disabled={pluginOff != null || busy} disabledReason={held} onClick={pickVideo}>
                {t('mocap.pickVideo')}
              </Btn>,
            )
          : row(
              'mocap_screen',
              t('mocap.screen'),
              awayWhy ?? (sources?.length === 0 && !loadingSources ? t('mocap.noSources') : t('mocap.screenDesc')),
              <Btn size="sm" disabled={pluginOff != null || following || awayWhy != null || loadingSources} disabledReason={held ?? awayWhy ?? undefined} onClick={() => setRefresh((n) => n + 1)}>
                {t(loadingSources ? 'mocap.refreshing' : 'mocap.refresh')}
              </Btn>,
              !!sources?.length && (
                <RadioDotGroup label={t('mocap.sourcesAria')} className={styles.sources}>
                  {([['screen', t('mocap.screens')], ['window', t('mocap.windows')]] as const).map(([kind, label]) => {
                    const list = sources.filter((src) => src.kind === kind);
                    return list.length > 0 && (
                      <span key={kind} role="group" aria-label={label} className={styles.group}>
                        <span className={styles.kind} aria-hidden="true">{label}</span>
                        {list.map((src) => (
                          <SourceCard key={src.id} source={src} selected={selectedSourceId === src.id} locked={following ? t('mocap.lockedSource') : undefined} onPick={() => setSelectedSourceId(src.id)} />
                        ))}
                      </span>
                    );
                  })}
                </RadioDotGroup>
              ),
            )}
      </div>
      <SecHead title={t('mocap.recognition')} />
      <ReadIssue q={optionsRead} what={t('reads.mocapOptions')} />
      <div className={`${rowStyles.stack} ${styles.rows}`}>
        {toggle('mocap_hands', t('mocap.hands'), t('mocap.handsDesc'), 'include_hands')}
        {!file && toggle('mocap_face', t('mocap.face'), t(noFaceModel ? 'mocap.faceModelDesc' : 'mocap.faceDesc'), 'include_face')}
      </div>

      {!file ? (
        !liveActive && live
      ) : (
        <>
          {busy ? (
            <LoadBar fraction={0} name={t('mocap.extracting')} indeterminate />
          ) : now.phase === 'done' ? (
            <div className={styles.done} role="group" aria-label={t('mocap.extracted')}>
              <DarkRow
                mark="ok"
                title={<span className={styles.whole}>{now.clip.title}</span>}
                sub={<span className={styles.whole}>{`${t('mocap.clipTitle', { seconds: now.clip.seconds.toFixed(1) })} │ ${t(now.kept ? 'mocap.kept' : 'mocap.keepSub')}`}</span>}
              />
              <div className={styles.keys}>
                <Btn size="deck" icon="play" disabled={pluginOff != null} disabledReason={pluginOff ?? undefined} onClick={() => play(now.clip.id)}>
                  {t('common:actions.play')}
                </Btn>
                <Btn size="deck" icon="star" pressed={now.kept} disabled={pluginOff != null} disabledReason={pluginOff ?? undefined} onClick={() => keep(now.clip.id, !now.kept)}>
                  {t(now.kept ? 'character:herMotions.unkeep' : 'mocap.keep')}
                </Btn>
                {now.kept && (
                  <Btn size="deck" tail="chev" onClick={() => p.onShow({ id: now.clip.id, prompt: now.clip.title })}>
                    {t('mocap.toKept')}
                  </Btn>
                )}
                <Btn size="deck" icon="refresh" disabled={pluginOff != null} disabledReason={pluginOff ?? undefined} onClick={capture}>
                  {t('mocap.again')}
                </Btn>
              </div>
            </div>
          ) : (
            <div className={styles.keys}>
              <Btn variant="primary" disabled={pluginOff != null || cut != null || !video} disabledReason={pluginOff ?? cut ?? t('mocap.pickFirst')} onClick={capture}>
                {t('mocap.start')}
              </Btn>
            </div>
          )}
          {now.phase === 'failed' && (
            <div role="alert">
              <DarkRow mark="warn" title={t('mocap.nothing')} sub={<span className={styles.whole}>{now.reason}</span>} />
            </div>
          )}
        </>
      )}
    </div>
  );
}
