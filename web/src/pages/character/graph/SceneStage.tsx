import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { useLivePreview } from '../../../features/character/usePreview';
import { Btn, KV } from '../../../ui';
import { failed } from '../operatorScene';
import { chainBlocks, stageRun } from './chainBlocks';
import { gapBand } from './chainPath';
import { clipName } from './graph';
import type { EditorCtx } from './GraphInspector';
import { sceneName } from './layout';
import { StageCell } from './StageCell';
import { secText } from './timing';
import styles from './Scenes.module.css';

/** What the stage plays: the motion alone, or `whole`, from the stance she enters it from and back. */
export interface Run {
  chain: string;
  whole: boolean;
}

interface SceneStageProps {
  c: EditorCtx;
  /** The occasion the motion is shown in. */
  scene: string;
  chain: string | null;
  run: Run | null;
  onRun: (run: Run | null) => void;
  /** Where on the page it is: another number once it moved. */
  place: number;
}

/** Her live preview and, under it, what the picked motion is made of. */
export function SceneStage({ c, scene, chain, run, onRun, place }: SceneStageProps) {
  const { t } = useTranslation(['motions', 'character']);
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  // A new request shows her idle again: this is what stops a sequence.
  const [request, setRequest] = useState(0);
  const off = c.lock !== null;
  const live = useLivePreview(stage, { character: c.g.character, action: undefined, request, blocked: off, place });
  const path = useMemo(() => (chain !== null && c.g.chains[chain] ? chainBlocks(c.g, c.ix, chain, c.over.blend_in) : null), [c.g, c.ix, chain, c.over.blend_in]);
  /** The last run she stood on the stage for: it is not sent again when the stage comes back into view. */
  const stood = useRef<Run | null>(null);
  if (live.phase === 'live') stood.current = run;
  const ready = run !== null && stood.current === run;
  const blocks = path && (run?.whole ? path.blocks : path.blocks.filter((b) => b.seg));
  const plan = JSON.stringify(blocks?.map((b) => [b.clip, b.blend, b.time]));
  const asked = useRef<{ run: Run; plan: string } | null>(null);
  const sent = useRef<Promise<unknown>>(Promise.resolve());
  const staged = useRef(false);
  /** The last run the stage began, and the ms it still plays of it. */
  const [began, setBegan] = useState<Run | null>(null);
  const left = useRef(0);
  useEffect(() => {
    if (run === null) {
      if (staged.current) setRequest((n) => n + 1);
      staged.current = false;
      return;
    }
    // She cannot be shown, the motion left the stage, or it is made of other parts now: what was asked for is over.
    if (off || run.chain !== chain || (asked.current?.run === run && asked.current.plan !== plan)) return onRun(null);
    asked.current = { run, plan };
    if (!ready || blocks === null) {
      // Cut by an edge of what it scrolls in the stage shows nothing. The motion plays once she stands there.
      stage?.closest('[role="listitem"]')?.scrollIntoView({ block: 'nearest' });
      // In a low window the row is higher than the list.
      stage?.scrollIntoView({ block: 'nearest' });
      return;
    }
    let over = false;
    // The shell refuses a sequence until the one before it has drawn.
    sent.current = sent.current.then(async () => {
      if (over) return;
      staged.current = true;
      try {
        const { sequence, time } = stageRun(blocks);
        await getBridge().avatar.preview.sequence(sequence);
        if (over) return;
        left.current = time * 1000;
        setBegan(run);
      } catch (e) {
        if (over) return;
        staged.current = false;
        onRun(null);
        failed(t('graph.tl.play'), c.toast)(e);
      }
    });
    return () => {
      over = true;
    };
  }, [run, ready, chain, plan, off]);
  const inView = live.phase === 'live';
  useEffect(() => {
    if (run === null || began !== run) return;
    const from = performance.now();
    // Out of view the shell pauses her, and goes on with the motion once she is back. Away for longer than the rest of it, the run is
    // over: `staged` stays, which shows her idle.
    const timer = window.setTimeout(() => {
      if (inView) staged.current = false;
      onRun(null);
    }, left.current);
    return () => {
      clearTimeout(timer);
      if (inView) left.current -= performance.now() - from;
    };
  }, [run, began, inView]);

  const segs = path?.blocks.filter((b) => b.seg) ?? [];
  const gaps = path?.blocks.slice(1).flatMap((b) => (b.gap == null ? [] : [b.gap])) ?? [];
  const also = c.pools.filter((p) => p.scene !== null && p.key !== scene && c.entriesOf(p).some((e) => e.clip === chain));
  const whole = run?.whole === true;
  const entry = path?.entry && c.ix.clips.get(path.entry.from)?.stance?.end;
  return (
    <div className={styles.side}>
      <StageCell cell={setStage} live={live} tag={chain && clipName(c.ix, chain)} />
      {path && (
        <div className={styles.about}>
          <Btn size="sm" variant="secondary" icon={whole ? 'stop' : 'play'} disabled={off} disabledReason={c.lock ?? undefined} onClick={() => onRun(whole ? null : { chain: chain!, whole: true })}>
            {whole ? t('graph.tl.stop') : entry === 'stand' ? t('scene.whole') : t('scene.wholeElse')}
          </Btn>
          <div className={styles.parts}>
            {segs.map((b) => (
              <span key={b.id} style={{ '--w': b.time } as CSSProperties} title={b.unknown ? t('graph.unknownTime') : secText(b.time)}>
                {b.role}
                <small>{b.unknown ? t('graph.unknownTime') : secText(b.time)}</small>
              </span>
            ))}
          </div>
          <KV
            items={[
              { key: t('graph.joints'), value: t(`graph.band.${gapBand(gaps.length > 0 ? Math.max(...gaps) : null)}`) },
              { key: t('scene.alsoIn'), value: also.length > 0 ? also.map(sceneName).join(t('character:save.join')) : t('scene.nowhere') },
            ]}
          />
        </div>
      )}
    </div>
  );
}
