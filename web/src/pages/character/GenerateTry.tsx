import { useEffect, useRef, useState } from 'react';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { failureLine } from '../../domain/errorText';
import type { Toast } from '../../shell/feedback';
import i18next from '../../i18n';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { offReason, switchRoute } from '../../shell/switches';
import { readServiceSetup } from '../settings/groups/Components';
import { Btn, TextArea } from '../../ui';
import { DarkRow, LoadBar, PowerState } from '../../ui/game';
import { HerMotions } from './HerMotions';
import { failed, playMotion } from './operatorScene';
import { SERVICE_COMPONENT } from '../../../../protocol/ui-bridge/components.mts';
import { MOTION_PROMPT_MAX } from '../../../../protocol/ui-bridge/motion.mts';
import styles from './GenerateTry.module.css';

interface GenerateTryProps {
  character: string;
  toast: Toast;
  stamp: number;
  selected: string | null;
  onSelect: (m: { id: string; prompt: string } | null) => void;
  onTable: (id: string) => void;
}

type Run =
  | { phase: 'idle' }
  | { phase: 'busy' }
  | { phase: 'done'; id: string; seconds: number; prompt: string; odd: boolean }
  | { phase: 'failed'; reason: string };

// agentd's reasons (motion/performer.py try_motion, motion/provider.py) by what the user can do; any other has no known cause.
const REASONS = {
  invalid: ['invalid'],
  offline: ['offline'],
  retarget_failed: ['retarget_failed'],
  timeout: ['timeout'],
  setup: ['no_service', 'unreachable'],
  start: ['ensure_failed'],
  access: ['http_401', 'http_403'],
  address: ['http_404'],
  format: ['unsupported_motion_format', 'invalid_motion_capabilities', 'invalid_motion_skeleton'],
  busy: ['provider_not_ready', 'busy', 'http_429', 'http_503'],
  generate_failed: ['generate_failed', 'quality', 'invalid_motion_format', 'motion_response_too_large', 'exceeds_max_seconds', 'off_heading'],
};

function tryReason(reason: string): string {
  if (reason === 'character_changed') return failureLine({ code: reason });
  const key = (Object.keys(REASONS) as Array<keyof typeof REASONS>).find((k) => REASONS[k].includes(reason)) ?? (/^(unsupported_|http_5\d\d$)/.test(reason) ? 'generate_failed' : null);
  return i18next.t(key ? `character:generate.reason.${key}` : 'domain:errorText.unknown');
}

export function GenerateTry(p: GenerateTryProps) {
  const { t } = useTranslation(['character', 'common', 'plugins']);
  // null until it is read; a failed read leaves it to the model's own answer.
  const [setup, setSetup] = useState<Awaited<ReturnType<typeof readServiceSetup>> | null>(null);
  const [text, setText] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  /** Counted as agentd counts them; what goes over is cut before the cursor, from the words just put in. */
  const fit = (value: string) => {
    const at = field.current!.selectionEnd, head = [...value.slice(0, at)], over = [...value].length - MOTION_PROMPT_MAX;
    setText(over > 0 ? head.slice(0, -over).join('') + value.slice(at) : value);
  };
  const composing = useRef(false);
  const [run, setRun] = useState<{ character: string; run: Run }>({ character: p.character, run: { phase: 'idle' } });
  const [made, setMade] = useState(0);
  // Only the newest request lands: one asked for the character shown before would take her slot.
  const asked = useRef(0);
  const shown = useRef(p.character);
  shown.current = p.character;
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  const { motion_generation: enabled, motion_capture: captures } = usePlugins();
  // Read again when an install of the component begins or ends.
  const installing = useRuntimeSnapshot()?.installs[SERVICE_COMPONENT.motion]?.state;
  useEffect(() => {
    if (enabled) readServiceSetup('motion').then(setSetup, () => setSetup({ app: false, off: false, unpublished: false }));
  }, [enabled, installing]);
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
          if (!r.ok && r.reason === 'no_service') setSetup((s) => s && { ...s, off: true });
          if (r.ok) setMade((n) => n + 1);
          if (r.ok && shown.current === character) {
            p.onSelect({ id: r.id, prompt });
            if (!r.odd && here.current && !document.hidden) void playMotion(r.id, p.toast).catch(failed(t('generate.play'), p.toast));
          }
          setRun({ character, run: r.ok ? { phase: 'done', id: r.id, seconds: r.seconds, prompt, odd: r.odd } : { phase: 'failed', reason: tryReason(r.reason) } });
        },
        (e: unknown) => mine() && setRun({ character, run: { phase: 'failed', reason: tryReason(errorText(e)) } }),
      );
  };

  if (enabled && setup === null) return null;
  if (!enabled || setup?.off) {
    const install = enabled && setup?.app && !setup.unpublished;
    const why = !enabled ? offReason('motion_generation')
      : setup?.unpublished ? i18next.t('settingsGroups:components.motion.none')
      : install ? t(setup.old ? 'generate.oldComponent' : 'generate.noComponent') : t('generate.noService');
    return (
      <div className={styles.pane}>
        <PowerState
          state={enabled ? 'unlinked' : 'off'}
          mode="block"
          title={t('plugins:motion_generation')}
          reason={why}
          action={{
            label: t(install ? (setup.old ? 'generate.update' : 'generate.install') : enabled ? 'generate.connect' : 'generate.turnOn'),
            onClick: () => navigate(enabled ? { page: 'features', item: 'svc_motion', ...(install && { focus: `set-comp_${SERVICE_COMPONENT.motion}` }) } : switchRoute('motion_generation')),
          }}
        >
          {null}
        </PowerState>
        <HerMotions key={p.character} character={p.character} stamp={p.stamp} toast={p.toast} selected={p.selected} onSelect={p.onSelect} onTable={p.onTable} off={enabled || captures ? undefined : offReason('motion_generation')} />
      </div>
    );
  }
  const busy = now.phase === 'busy';
  const empty = text.trim() === '';
  return (
    <div className={styles.pane} data-generate="">
      <div className={styles.ask}>
        <TextArea
          label={t('generate.prompt')}
          value={text}
          ref={field}
          onChange={(value) => (composing.current ? setText(value) : fit(value))}
          onCompositionStart={() => (composing.current = true)}
          onCompositionEnd={(e) => {
            composing.current = false;
            fit(e.currentTarget.value);
          }}
          rows={3}
          placeholder={t('generate.placeholder')}
          disabled={busy}
          suffix={
            <Btn variant="primary" tail="bolt" loading={busy} disabled={empty} disabledReason={t('generate.needPrompt')} onClick={generate}>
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
            mark={now.odd ? 'warn' : 'ok'}
            title={<span className={styles.whole}>{now.prompt}</span>}
            sub={<span className={styles.whole}>{now.odd ? t('generate.oddNote') : t('generate.madeSeconds', { seconds: now.seconds.toFixed(1) })}</span>}
            end={
              <Btn size="sm" disabled={empty} disabledReason={t('generate.needPrompt')} onClick={generate}>
                {t('generate.again')}
              </Btn>
            }
          />
        </div>
      ) : null}
      {now.phase === 'failed' && (
        <div role="alert">
          <DarkRow mark="warn" title={t('generate.failed')} sub={<span className={styles.whole}>{now.reason}</span>} />
        </div>
      )}
      <HerMotions key={p.character} character={p.character} stamp={made + p.stamp} toast={p.toast} selected={p.selected} onSelect={p.onSelect} onTable={p.onTable} />
    </div>
  );
}
