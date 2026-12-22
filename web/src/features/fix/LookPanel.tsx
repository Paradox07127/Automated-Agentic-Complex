import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import errors from '../../../../protocol/errors/errors.json' with { type: 'json' };
import type { FailureActionId, FailureTable } from '../../../../protocol/errors/errors.generated.ts';
import { getBridge } from '../../bridge';
import { AgentdCallError, get, post } from '../../bridge/agentd';
import type { LookPreviewResponse, LookResponse } from '../../bridge/agentd-routes.generated';
import type { CharacterEntry } from '../../bridge/character';
import type { ErrorRecordRow } from '../../bridge/logs';
import { useRuntimePublic } from '../../data/runtime';
import type { WireRuntimePublic } from '../../domain';
import { failureEntry, failureWords } from '../../domain/errorText';
import { RUNTIME_ERROR } from '../../domain/runtimeError';
import { unmasked } from '../../i18n/unmask';
import { navigate } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { Btn, CharacterArt, Fold } from '../../ui';
import { FixActions } from './FixCard';
import styles from './LookPanel.module.css';

const HOUR_MS = 3_600_000;
const RECORDS_MAX = 20;
const ITEM_IDS = ['error', 'records', 'app', 'status', 'manual'] as const;

interface LookRecord {
  t: string;
  component: string;
  code: string;
  message: string | null;
  detail: string | null;
}

/** What goes with `code`: records of the same code or of the component its newest record names, from the last hour, newest first, at most 20. */
function lookRecords(rows: readonly ErrorRecordRow[], code: string, now: number): LookRecord[] {
  const sorted = [...rows].sort((a, b) => b.at - a.at);
  const component = sorted.find((r) => r.code === code)?.component;
  return sorted
    .filter((r) => now - r.at <= HOUR_MS && (r.code === code || r.component === component))
    .slice(0, RECORDS_MAX)
    .map((r) => ({ t: new Date(r.at).toISOString(), component: r.component, code: r.code, message: r.message, detail: r.detail }));
}

async function previewRequest(code: string, detail: string | undefined) {
  const bridge = getBridge();
  const [log, info, runtime] = await Promise.all([bridge.logs.errors(), bridge.app.info(), bridge.app.runtime()]);
  return {
    code,
    detail: detail || null,
    records: lookRecords(log.records, code, Date.now()),
    app: { version: info.version, os: info.os, processes: Object.fromEntries(Object.entries(runtime.processes).map(([name, p]) => [name, p.state])) },
  };
}

type Caps = { items: Record<string, { state: string; reason: string | null } | undefined> };
type Route = WireRuntimePublic['routes']['judge'];

/** Why the look cannot run now; `wait` until /capabilities and /character/runtime answer. */
type Gate = { kind: 'ok' | 'wait' | 'off' | 'down' } | { kind: 'cap'; code: string };

/** The look runs on the judge route (semantic.py ROUTE), which /capabilities' generation, the main kernel, does not report. */
function capGate(caps: Caps | undefined, judge: Route | undefined): Gate {
  if (judge && !judge.ready) return { kind: 'cap', code: judge.error ?? '' };
  const mouth = caps?.items.mouth;
  if (mouth?.state === 'unavailable' || mouth?.state === 'degraded') return { kind: 'cap', code: mouth.reason ?? '' };
  return { kind: 'ok' };
}

const isDown = (e: unknown) => e instanceof AgentdCallError && e.status === 0;

type Item = { id: string; text: string };
type Her = Pick<CharacterEntry, 'name' | 'head'> | null;
type Step =
  | { s: 'idle' }
  | { s: 'loading' }
  | { s: 'preview'; items: Item[]; off: ReadonlySet<string>; sending: boolean }
  | { s: 'answer'; text: string; actions: FailureActionId[]; her: Her }
  | { s: 'failed'; code: string; retry: () => void };

const isAction = (id: string): id is FailureActionId => id in (errors as FailureTable).actions;

interface LookPanelProps {
  code: string;
  detail?: string | undefined;
  /** The card's fix buttons, in the row the look button joins. */
  actions: ReactNode;
  /** Called before any of its buttons leads away. */
  onNav?: (() => void) | undefined;
}

/** 「让角色看看」: a preview of what she will be sent, the user's picks, then her answer with fixes from the action table. */
export function LookPanel({ code, detail, actions, onNav }: LookPanelProps) {
  const { t } = useTranslation(['features', 'common']);
  const plugins = usePlugins();
  // A failed read is read again when agentd turns running (agentdUp.ts), so a restart from 'down' offers the look again.
  const caps = useQuery({ queryKey: ['capabilities'], queryFn: () => get<Caps>('/capabilities'), enabled: plugins.light_ai });
  const judge = useRuntimePublic({ enabled: plugins.light_ai, select: (r) => r.routes.judge });
  const [step, setStep] = useState<Step>({ s: 'idle' });
  // Each start or 取消 moves this on; a reply for an earlier one is dropped.
  const run = useRef(0);

  useEffect(
    () => () => {
      run.current++;
    },
    [],
  );

  const gate: Gate = !plugins.light_ai
    ? { kind: 'off' }
    : isDown(caps.error)
      ? { kind: 'down' }
      : caps.isPending || judge.isPending
        ? { kind: 'wait' }
        : capGate(caps.data, judge.data);

  const fail = (n: number, e: unknown, retry: () => void) => {
    if (n === run.current) setStep({ s: 'failed', code: e instanceof AgentdCallError ? e.code : '', retry });
  };

  const preview = () => {
    const n = ++run.current;
    setStep({ s: 'loading' });
    previewRequest(code, detail)
      .then((body) => post<LookPreviewResponse>('/say/look/preview', body))
      .then(
        (r) => n === run.current && setStep({ s: 'preview', items: r.items, off: new Set(), sending: false }),
        (e: unknown) => fail(n, e, preview),
      );
  };

  const send = (items: Item[]) => {
    const n = ++run.current;
    setStep((p) => (p.s === 'preview' ? { ...p, sending: true } : { s: 'loading' }));
    const bridge = getBridge();
    const her: Promise<Her> = bridge.capabilities.avatar ? bridge.character.list().then((l) => l.find((c) => c.active) ?? null, () => null) : Promise.resolve(null);
    Promise.all([post<LookResponse>('/say/look', { code, items }), her]).then(
      ([r, who]) => n === run.current && setStep({ s: 'answer', text: r.text, actions: r.actions.filter(isAction), her: who }),
      (e: unknown) => fail(n, e, () => send(items)),
    );
  };

  const cancel = () => {
    run.current++;
    setStep({ s: 'idle' });
  };

  const toggle = (id: string) =>
    setStep((p) => {
      if (p.s !== 'preview') return p;
      const off = new Set(p.off);
      if (!off.delete(id)) off.add(id);
      return { ...p, off };
    });

  const goPlugin = () => {
    onNav?.();
    navigate({ page: 'settings', group: 'perm', item: 'plugins.light_ai' });
  };

  const label = (id: string) => ((ITEM_IDS as readonly string[]).includes(id) ? t(`fix.look.items.${id as (typeof ITEM_IDS)[number]}`) : id);

  return (
    <>
      <div className={styles.row}>
        {actions}
        <Btn size="sm" disabled={gate.kind !== 'ok' || step.s === 'preview'} loading={step.s === 'loading'} onClick={preview}>
          {t('fix.look.ask')}
        </Btn>
        {gate.kind === 'off' && (
          <span className={styles.why} data-look="off">
            <span>{t('fix.look.off')}</span>
            <Btn size="sm" go onClick={goPlugin}>
              {t('common:actions.turnOnInSettings')}
            </Btn>
          </span>
        )}
        {gate.kind === 'down' && (
          <span className={styles.why} data-look="off">
            <span>{t('fix.look.down')}</span>
            <FixActions code="offline" ids={['restart_backend']} />
          </span>
        )}
        {gate.kind === 'cap' && <Why code={gate.code} onNav={onNav} />}
      </div>
      {step.s === 'preview' && (
        <div className={styles.panel} data-look="preview">
          {step.items.map((it) => (
            <div key={it.id} className={styles.item}>
              <input type="checkbox" aria-label={label(it.id)} checked={!step.off.has(it.id)} disabled={step.sending} onChange={() => toggle(it.id)} />
              <Fold label={label(it.id)} rows={it.text.split('\n').length}>
                <pre className={styles.text} data-selectable="">
                  {unmasked(it.text)}
                </pre>
              </Fold>
            </div>
          ))}
          <div className={styles.foot}>
            {step.sending && <span className={styles.wait}>{t('fix.look.sending')}</span>}
            <Btn size="sm" variant="text" onClick={cancel}>
              {t('common:actions.cancel')}
            </Btn>
            <Btn
              size="sm"
              variant="primary"
              disabled={step.items.every((it) => step.off.has(it.id))}
              loading={step.sending}
              onClick={() => send(step.items.filter((it) => !step.off.has(it.id)))}
            >
              {t('fix.look.send')}
            </Btn>
          </div>
        </div>
      )}
      {step.s === 'answer' && (
        <div className={styles.her} data-look="answer">
          <span className={styles.face}>
            <CharacterArt src={step.her?.head} kind="head" w={56} h={56} />
          </span>
          <div className={styles.body}>
            {step.her?.name && <b className={styles.who}>{step.her.name}</b>}
            <p className={styles.say} data-selectable="">
              {unmasked(step.text)}
            </p>
            <FixActions code={code} ids={step.actions} onNav={onNav} />
          </div>
        </div>
      )}
      {step.s === 'failed' && (
        <div className={styles.panel} data-look="failed">
          <div className={styles.row}>
            <Why code={step.code} onNav={onNav} />
            <Btn size="sm" onClick={step.retry}>
              {t('common:actions.retry')}
            </Btn>
            <Btn size="sm" variant="text" onClick={cancel}>
              {t('common:actions.cancel')}
            </Btn>
          </div>
        </div>
      )}
    </>
  );
}

/** Why the model cannot answer: the error table's words and fixes, else the kernel's runtime words with 打开内核设置. */
function Why({ code, onNav }: { code: string; onNav: (() => void) | undefined }) {
  const runtime = failureEntry(code) ? undefined : RUNTIME_ERROR[code];
  return (
    <span className={styles.why} data-look="off">
      <span>{runtime ? runtime.label : failureWords({ code }).reason}</span>
      <FixActions code={code} onNav={onNav} {...(runtime ? { ids: ['open_kernel'] as const } : {})} />
    </span>
  );
}
