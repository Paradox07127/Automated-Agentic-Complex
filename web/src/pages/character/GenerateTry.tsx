// 角色页 动作 →「生成」: a line of text to the user's motion model, the clip it makes played once on the live preview and selected
// for the bar's 桌面预览. Without a model connected, only the way to connect one.
import { useEffect, useRef, useState } from 'react';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { Toast } from '../../shell/feedback';
import i18next from '../../i18n';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { offReason, switchRoute } from '../../shell/switches';
import { Btn, TextArea } from '../../ui';
import { DarkRow, LoadBar } from '../../ui/game';
import { HerMotions } from './HerMotions';
import { failed } from './operatorScene';
import { MOTION_PROMPT_MAX } from '../../../../protocol/ui-bridge/motion.mts';
import styles from './GenerateTry.module.css';

interface GenerateTryProps {
  /** The character the page shows; a clip made for another one is dropped. */
  character: string;
  toast: Toast;
  /** Changes after the desktop played one of her motions; 角色的动作 reads again. */
  stamp: number;
  /** The motion the bar's 桌面预览 plays. */
  selected: string | null;
  onSelect: (m: { id: string; seconds: number; prompt: string } | null) => void;
}

type Run =
  | { phase: 'idle' }
  | { phase: 'busy' }
  | { phase: 'done'; id: string; seconds: number; prompt: string }
  | { phase: 'failed'; reason: string };

// agentd's reasons (motion/performer.py try_motion, motion/provider.py) by what the user can do; any other has no known cause.
const SETUP = ['no_service', 'ensure_failed', 'unreachable'];
const ACCESS = ['http_401', 'http_403'];
const FORMAT = ['unsupported_motion_format', 'invalid_motion_capabilities', 'invalid_motion_skeleton'];
const BUSY = ['provider_not_ready', 'busy', 'http_429', 'http_503'];
/** The motion service answered but made nothing usable. */
const SERVICE = ['generate_failed', 'quality', 'invalid_motion_format', 'motion_response_too_large', 'exceeds_max_seconds', 'off_heading'];

/** What the user reads for `motion.tryGenerate`'s reason. */
function tryReason(reason: string): string {
  // timeout: a connect that timed out and a generation that ran long are the same code in agentd.
  const key = reason === 'invalid' || reason === 'offline' || reason === 'retarget_failed' || reason === 'timeout' ? reason
    : SETUP.includes(reason) ? 'setup'
    : ACCESS.includes(reason) ? 'access'
    : reason === 'http_404' ? 'address'
    : FORMAT.includes(reason) ? 'format'
    : BUSY.includes(reason) ? 'busy'
    : SERVICE.includes(reason) || reason.startsWith('unsupported_') || /^http_5\d\d$/.test(reason) ? 'generate_failed'
    : null;
  return i18next.t(key ? `character:generate.reason.${key}` : 'character:api.noReason');
}

export function GenerateTry(p: GenerateTryProps) {
  const { t } = useTranslation(['character', 'common']);
  // null until services.read answers; a failed read leaves it to the model's own answer.
  const [off, setOff] = useState<boolean | null>(null);
  const [text, setText] = useState('');
  const [run, setRun] = useState<{ character: string; run: Run }>({ character: p.character, run: { phase: 'idle' } });
  // Clips made so far: each one joins 角色的动作.
  const [made, setMade] = useState(0);
  // Only the newest request lands: one asked for the character shown before would take her slot.
  const asked = useRef(0);
  const shown = useRef(p.character);
  shown.current = p.character;
  const enabled = usePlugins().motion_generation;
  useEffect(() => {
    // The plug-in off asks no motion service: the pane says where to turn it on and lists her saved motions.
    if (enabled)
      getBridge()
        .services.read()
        .then(
          (records) => setOff(records.motion.mode === 'off'),
          () => setOff(false),
        );
  }, [enabled]);
  const now = run.character === p.character ? run.run : ({ phase: 'idle' } as const);

  const generate = () => {
    const prompt = text.trim();
    const character = p.character;
    const k = ++asked.current;
    const mine = () => k === asked.current;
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
            p.onSelect({ id: r.id, seconds: r.seconds, prompt });
            void getBridge().avatar.preview.playGenerated(r.id).catch(failed(t('generate.play'), p.toast));
          }
          setRun({ character, run: r.ok ? { phase: 'done', id: r.id, seconds: r.seconds, prompt } : { phase: 'failed', reason: tryReason(r.reason) } });
        },
        (e: unknown) => mine() && setRun({ character, run: { phase: 'failed', reason: tryReason(errorText(e)) } }),
      );
  };

  // Off makes and plays nothing, but the motions she already made stay the user's to see and delete.
  if (!enabled)
    return (
      <div className={styles.pane}>
        <div className={styles.connect} data-generate="plugin-off">
          <p className={styles.why}>{offReason('motion_generation')}</p>
          <Btn variant="primary" go onClick={() => navigate(switchRoute('motion_generation'))}>
            {t('generate.turnOn')}
          </Btn>
        </div>
        <HerMotions character={p.character} stamp={p.stamp} toast={p.toast} selected={p.selected} onSelect={p.onSelect} off={offReason('motion_generation')} />
      </div>
    );
  if (off === null) return null;
  if (off)
    return (
      <div className={styles.connect} data-generate="off">
        <p className={styles.why}>{t('generate.noService')}</p>
        <Btn variant="primary" go onClick={() => navigate({ page: 'settings', group: 'perm', item: 'svc_motion' })}>
          {t('generate.connect')}
        </Btn>
      </div>
    );
  const busy = now.phase === 'busy';
  const empty = text.trim() === '';
  return (
    <div className={styles.pane} data-generate="">
      <div className={styles.ask}>
        <TextArea
          label={t('generate.prompt')}
          value={text}
          onChange={setText}
          maxLength={MOTION_PROMPT_MAX}
          rows={3}
          placeholder={t('generate.placeholder')}
          disabled={busy}
          suffix={
            <Btn variant="primary" tail="bolt" loading={busy} disabled={empty} {...(empty ? { disabledReason: t('generate.needPrompt') } : {})} onClick={generate}>
              {t('common:nav.generate')}
            </Btn>
          }
        />
      </div>
      {busy ? (
        <LoadBar fraction={0} name={t('generate.busy')} indeterminate />
      ) : now.phase === 'done' ? (
        <div role="group" aria-label={t('generate.result')}>
          <DarkRow
            mark="ok"
            title={now.prompt}
            sub={t('generate.madeSeconds', { seconds: now.seconds.toFixed(1) })}
            end={
              <Btn size="sm" disabled={empty} {...(empty ? { disabledReason: t('generate.needPrompt') } : {})} onClick={generate}>
                {t('generate.again')}
              </Btn>
            }
          />
        </div>
      ) : null}
      {now.phase === 'failed' && (
        <div role="alert">
          <DarkRow mark="warn" title={t('generate.failed')} sub={now.reason} />
        </div>
      )}
      <HerMotions character={p.character} stamp={made + p.stamp} toast={p.toast} selected={p.selected} onSelect={p.onSelect} />
    </div>
  );
}
