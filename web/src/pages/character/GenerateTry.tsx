// 角色页 动作 →「生成」: a line of text to the user's motion model, the clip it makes played on the live preview. Without a model
// connected, only the way to connect one.
import { useEffect, useRef, useState } from 'react';
import { getBridge } from '../../bridge';
import { MOTION_PROMPT_MAX } from '../../bridge/character';
import type { Toast } from '../../features/character/feedback';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { switchRoute } from '../../shell/switches';
import { TextArea } from '../../ui';
import { DarkRow, LoadBar, WhiteCapsule, YellowKey } from '../../ui/game';
import { failed } from './operatorScene';
import styles from './GenerateTry.module.css';

export interface GenerateTryProps {
  /** The character the page shows; a clip made for another one is dropped. */
  character: string;
  toast: Toast;
}

type Run =
  | { phase: 'idle' }
  | { phase: 'busy' }
  | { phase: 'done'; id: string; seconds: number; prompt: string }
  | { phase: 'failed'; reason: string };

/** What the user reads for `motion.tryGenerate`'s reason. */
export function tryReason(reason: string): string {
  if (reason === 'invalid') return '动作模型不接受这段描述，换个说法再试';
  if (reason === 'offline') return '后台没有连上';
  if (reason === 'generate_failed') return '动作模型没有生成出来';
  if (reason === 'retarget_failed') return '生成的动作套不到这个角色身上';
  return `生成失败：${reason}`;
}

export function GenerateTry(p: GenerateTryProps) {
  // null until services.read answers; a failed read leaves it to the model's own answer.
  const [off, setOff] = useState<boolean | null>(null);
  const [text, setText] = useState('');
  const [run, setRun] = useState<{ character: string; run: Run }>({ character: p.character, run: { phase: 'idle' } });
  const live = useRef(true);
  // Only the newest request lands: one asked for the character shown before would take her slot.
  const asked = useRef(0);
  const enabled = usePlugins().motion_generation;
  useEffect(() => {
    live.current = true;
    getBridge()
      .services.read()
      .then(
        (records) => live.current && setOff(records.motion.mode === 'off'),
        () => live.current && setOff(false),
      );
    return () => {
      live.current = false;
    };
  }, []);
  const now = run.character === p.character ? run.run : ({ phase: 'idle' } as const);

  const generate = () => {
    const prompt = text.trim();
    const character = p.character;
    const k = ++asked.current;
    const mine = () => live.current && k === asked.current;
    setRun({ character, run: { phase: 'busy' } });
    getBridge()
      .motion.tryGenerate(prompt)
      .then(
        (r) => {
          if (!mine()) return;
          if (!r.ok && r.reason === 'no_service') setOff(true);
          setRun({ character, run: r.ok ? { phase: 'done', id: r.id, seconds: r.seconds, prompt } : { phase: 'failed', reason: tryReason(r.reason) } });
        },
        (e: unknown) => mine() && setRun({ character, run: { phase: 'failed', reason: tryReason(e instanceof Error ? e.message : String(e)) } }),
      );
  };
  const play = (id: string) => void getBridge().avatar.preview.playGenerated(id).catch(failed('播放生成的动作', p.toast));

  if (!enabled)
    return (
      <div className={styles.connect} data-generate="plugin-off">
        <YellowKey label="去开启" icon="sync" micro="Motion generation" onClick={() => navigate(switchRoute('motion_generation'))} />
      </div>
    );
  if (off === null) return null;
  if (off)
    return (
      <div className={styles.connect} data-generate="off">
        <YellowKey label="去连接" icon="sync" micro="Motion model" onClick={() => navigate({ page: 'settings', group: 'services', item: 'svc_motion' })} />
      </div>
    );
  const busy = now.phase === 'busy';
  return (
    <div className={styles.pane} data-generate="">
      <TextArea label="动作描述" value={text} onChange={setText} maxLength={MOTION_PROMPT_MAX} rows={4} placeholder="开心地挥手，再转一圈" disabled={busy} />
      {busy ? (
        <LoadBar fraction={0} name="生成动作" indeterminate />
      ) : now.phase === 'done' ? (
        <div className={styles.done} role="group" aria-label="生成的动作">
          <DarkRow mark="ok" title={now.prompt} sub={`${now.seconds.toFixed(1)} 秒`} />
          <div className={styles.keys}>
            <WhiteCapsule label="播放" icon="play" tone="accent" size="lg" onClick={() => play(now.id)} />
            <WhiteCapsule label="再生成" icon="refresh" size="lg" disabled={text.trim() === ''} onClick={generate} />
          </div>
        </div>
      ) : (
        <div className={styles.keys}>
          <YellowKey label="生成" icon="bolt" micro="Generate" disabled={text.trim() === ''} onClick={generate} />
        </div>
      )}
      {now.phase === 'failed' && (
        <div role="alert">
          <DarkRow mark="warn" title="没有生成出来" sub={now.reason} />
        </div>
      )}
    </div>
  );
}
