// 角色页 动作 →「生成」: a line of text to the user's motion model, the clip it makes played once on the live preview and selected
// for the bar's 桌面预览. Without a model connected, only the way to connect one.
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { MOTION_PROMPT_MAX } from '../../bridge/character';
import type { Toast } from '../../features/character/feedback';
import i18next from '../../i18n';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { switchRoute } from '../../shell/switches';
import { TextArea } from '../../ui';
import { DarkRow, LoadBar, WhiteCapsule, YellowKey } from '../../ui/game';
import { HerMotions } from './HerMotions';
import { failed } from './operatorScene';
import styles from './GenerateTry.module.css';

export interface GenerateTryProps {
  /** The character the page shows; a clip made for another one is dropped. */
  character: string;
  toast: Toast;
  /** Changes after the desktop played one of her motions; 角色的动作 reads again. */
  stamp: number;
  /** The motion the bar's 桌面预览 plays. */
  selected: string | null;
  onSelect: (m: { id: string; seconds: number } | null) => void;
}

type Run =
  | { phase: 'idle' }
  | { phase: 'busy' }
  | { phase: 'done'; id: string; seconds: number; prompt: string }
  | { phase: 'failed'; reason: string };

// agentd's reasons (motion/performer.py try_motion, motion/provider.py) by what the user can do; any other reads as generate_failed.
const SETUP = ['no_service', 'ensure_failed', 'unreachable', 'http_401', 'http_403', 'http_404', 'unsupported_motion_format',
  'invalid_motion_capabilities', 'invalid_motion_skeleton'];
const BUSY = ['timeout', 'provider_not_ready', 'busy', 'http_429', 'http_503'];

/** What the user reads for `motion.tryGenerate`'s reason. */
export function tryReason(reason: string): string {
  const key = reason === 'invalid' || reason === 'offline' || reason === 'retarget_failed' ? reason
    : SETUP.includes(reason) ? 'setup'
    : BUSY.includes(reason) ? 'busy'
    : 'generate_failed';
  return i18next.t(`character:generate.reason.${key}`);
}

export function GenerateTry(p: GenerateTryProps) {
  const { t } = useTranslation(['character', 'common']);
  // null until services.read answers; a failed read leaves it to the model's own answer.
  const [off, setOff] = useState<boolean | null>(null);
  const [text, setText] = useState('');
  const [run, setRun] = useState<{ character: string; run: Run }>({ character: p.character, run: { phase: 'idle' } });
  // Clips made so far: each one joins 角色的动作.
  const [made, setMade] = useState(0);
  const live = useRef(true);
  // Only the newest request lands: one asked for the character shown before would take her slot.
  const asked = useRef(0);
  const shown = useRef(p.character);
  shown.current = p.character;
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
          if (r.ok) setMade((n) => n + 1);
          // Only the character it was made for gets it on the preview and the bar.
          if (r.ok && shown.current === character) {
            p.onSelect({ id: r.id, seconds: r.seconds });
            void getBridge().avatar.preview.playGenerated(r.id).catch(failed(t('generate.play'), p.toast));
          }
          setRun({ character, run: r.ok ? { phase: 'done', id: r.id, seconds: r.seconds, prompt } : { phase: 'failed', reason: tryReason(r.reason) } });
        },
        (e: unknown) => mine() && setRun({ character, run: { phase: 'failed', reason: tryReason(e instanceof Error ? e.message : String(e)) } }),
      );
  };

  if (!enabled)
    return (
      <div className={styles.connect} data-generate="plugin-off">
        <YellowKey label={t('generate.turnOn')} icon="sync" micro="Motion generation" onClick={() => navigate(switchRoute('motion_generation'))} />
      </div>
    );
  if (off === null) return null;
  if (off)
    return (
      <div className={styles.connect} data-generate="off">
        <YellowKey label={t('generate.connect')} icon="sync" micro="Motion model" onClick={() => navigate({ page: 'settings', group: 'services', item: 'svc_motion' })} />
      </div>
    );
  const busy = now.phase === 'busy';
  return (
    <div className={styles.pane} data-generate="">
      <TextArea label={t('generate.prompt')} value={text} onChange={setText} maxLength={MOTION_PROMPT_MAX} rows={4} placeholder={t('generate.placeholder')} disabled={busy} />
      {busy ? (
        <LoadBar fraction={0} name={t('generate.busy')} indeterminate />
      ) : now.phase === 'done' ? (
        <div className={styles.done} role="group" aria-label={t('generate.result')}>
          <DarkRow mark="ok" title={now.prompt} sub={t('generate.seconds', { seconds: now.seconds.toFixed(1) })} />
          <div className={styles.keys}>
            <WhiteCapsule label={t('generate.again')} icon="refresh" size="lg" disabled={text.trim() === ''} onClick={generate} />
          </div>
        </div>
      ) : (
        <div className={styles.keys}>
          <YellowKey label={t('common:nav.generate')} icon="bolt" micro="Generate" disabled={text.trim() === ''} onClick={generate} />
        </div>
      )}
      {now.phase === 'failed' && (
        <div role="alert">
          <DarkRow mark="warn" title={t('generate.failed')} sub={now.reason} />
        </div>
      )}
      <HerMotions character={p.character} stamp={made + p.stamp} toast={p.toast} selected={p.selected} onSelect={p.onSelect} />
    </div>
  );
}
