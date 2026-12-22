// 经过: one turn's trace events and its run's tool items as steps, 收到 → 上下文 → 判断 → 想 (its tool calls and approvals
// under it) → 回复 → 语音 → 动作. Times are ms after the turn's start.
import { formatMs, isoToMs, secToMs } from '../../domain';
import type { WireRunItem, WireTraceTurn } from '../../domain/wire';
import i18next, { intlLocale } from '../../i18n';
import type { TiMem } from '../chat/turnTrace';
import { KERNEL_LABEL } from '../settings/fields';
import { SRC_WORD, type TextEvent } from './data';
import { isIn } from './lanes';
import { finiteNumber, nonEmptyString } from '../../../../protocol/ui-bridge/values.mts';

export type StepSt = 'ok' | 'fail' | 'cut' | 'wait' | 'skip' | 'run';
export type StepIcon = 'in' | 'ctx' | 'judge' | 'kernel' | 'tool' | 'shield' | 'say' | 'voice' | 'motion';
/** A run of text: `d` dim, `m` code face, `b` bold. */
export type Part = { t: string; k?: 'd' | 'm' | 'b' };
export interface Raw {
  label: string;
  lines: string[];
  /** Open at once (an error's output). */
  open?: boolean;
}
export interface Step {
  id: string;
  icon: StepIcon;
  name: string;
  sub: boolean;
  t0: number;
  dur: number;
  st: StepSt;
  sum: Part[];
  kv: Array<[string, Part[]]>;
  mems?: Array<TiMem & { fresh?: boolean }>;
  judge?: Array<{ label: string; p: number; on: boolean }>;
  raw?: Raw;
  /** 首字, ms after the turn's start. */
  ttft?: number;
}

export interface Turn {
  steps: Step[];
  /** The turn's length on the time axis. */
  total: number;
  ttft: number | null;
  /** `in` is the input neither read from nor written to the cache; `cache` the input read from it, `write` the input written to it. */
  tokens: { in: number; out: number; cache: number | null; write: number | null } | null;
  cost: number | null;
  model: string | null;
  stop: string | null;
  /** turn.settled's error code, else the row's. */
  code: string | null;
  input: string | null;
  events: TextEvent[];
}

const textOf = (e: TextEvent | undefined) => nonEmptyString(e?.text?.text);
const d = (t: string): Part => ({ t, k: 'd' });
const m = (t: string): Part => ({ t, k: 'm' });

/** A translated sentence as parts: `<b>…</b>` bold, the rest plain. */
const rich = (s: string): Part[] => s.split(/<b>(.*?)<\/b>/).flatMap((t, i): Part[] => (t === '' ? [] : [i % 2 ? { t, k: 'b' } : { t }]));

const inputName = (source: string) => (SRC_WORD[source] ? i18next.t(`trace:steps.input.${SRC_WORD[source]}`) : source);
const JUDGE = ['speak', 'wait', 'silent', 'want_comment', 'useful', 'need_image', 'next_check'] as const;
const judgeName = (id: string) => (isIn(JUDGE, id) ? i18next.t(`trace:steps.judgeAnswer.${id}`) : id);
type ToolWord = 'exec' | 'read' | 'list' | 'write' | 'edit' | 'move' | 'search' | 'fetch';
const TOOL: Readonly<Record<string, ToolWord>> = { exec_command: 'exec', shell: 'exec', bash: 'exec', Bash: 'exec', read_file: 'read', Read: 'read',
  list_dir: 'list', write_file: 'write', Write: 'write', Edit: 'edit', apply_patch: 'edit', move_files: 'move', web_search: 'search', fetch: 'fetch' };
const toolName = (t: string) => (TOOL[t] ? i18next.t(`trace:steps.toolName.${TOOL[t]}`) : t);
/** A tool.settled error_code that is the user's answer to its confirmation card, not a failure. */
const UNASKED = ['user_declined', 'user_dismissed', 'approval_expired'] as const;
const lines = (s: string) => s.replace(/\n$/, '').split('\n');

interface At {
  e: TextEvent;
  at: number;
}

function span(list: At[]): { t0: number; end: number } | null {
  if (list.length === 0) return null;
  const end = Math.max(...list.map((x) => x.at));
  const started = list.find((x) => /\.(started|requested|opened)$/.test(x.e.kind));
  const timed = list.find((x) => x.e.duration_ms != null);
  const t0 = started && started.at < end ? started.at : timed ? end - (timed.e.duration_ms ?? 0) : Math.min(...list.map((x) => x.at));
  // All before the turn's start (a proactive judge precedes its input.received): kept whole at 0, the axis has no negative side.
  if (end < 0) return { t0: 0, end: end - Math.min(t0, end) };
  return { t0: Math.max(0, Math.min(t0, end)), end };
}

/** Tool calls of the run ledger by name, oldest first, each with its result. */
function receipts(items: readonly WireRunItem[]) {
  const results = new Map(items.filter((i) => i.kind === 'tool_result' && i.parent_item_id).map((i) => [i.parent_item_id, i]));
  return items.filter((i) => i.kind === 'tool_call').map((call) => ({ call, result: results.get(call.item_id) }));
}

export interface TurnInput {
  row: WireTraceTurn;
  events: TextEvent[];
  skew?: Record<string, number>;
  items?: readonly WireRunItem[];
  mems?: TiMem[];
  learned?: TiMem[];
}

export function buildTurn({ row, events, skew = {}, items = [], mems = [], learned = [] }: TurnInput): Turn {
  const start = isoToMs(row.started_at);
  const evs: At[] = events.map((e) => ({ e, at: isoToMs(e.t_wall) - start + (skew[`${e.producer}/${e.producer_epoch}`] ?? 0) })).sort((a, b) => a.at - b.at);
  const of = (...kinds: string[]) => evs.filter((x) => kinds.some((k) => (k.endsWith('.') ? x.e.kind.startsWith(k) : x.e.kind === k)));
  const first = (kind: string) => evs.find((x) => x.e.kind === kind);
  const steps: Step[] = [];
  const open = row.result === 'open';

  const input = first('input.received');
  const inText = textOf(input?.e);
  const source = nonEmptyString(input?.e.attrs.source) ?? row.source;
  const len = finiteNumber((input?.e.attrs.text as Record<string, unknown> | undefined)?.len) ?? row.len;
  steps.push({
    id: 'in', icon: 'in', name: i18next.t('trace:steps.name.in'), sub: false, t0: 0, dur: 0, st: 'ok',
    sum: [{ t: inputName(source) }, ...(len != null ? [d(` │ ${i18next.t('trace:steps.chars', { count: len })}`)] : [])],
    kv: [],
    ...(inText ? { raw: { label: i18next.t('trace:steps.inputRaw'), lines: lines(inText) } } : {}),
  });

  const ctx = of('context.assembled', 'observation.');
  const ctxSpan = span(ctx);
  if (ctxSpan || mems.length > 0 || learned.length > 0) {
    const req = first('observation.requested');
    const seen = evs.findLast((x) => x.e.kind === 'observation.settled');
    const read = nonEmptyString(seen?.e.attrs.state) === 'ready';
    const app = nonEmptyString(seen?.e.attrs.app);
    const title = nonEmptyString(seen?.e.attrs.title);
    const mode = nonEmptyString(req?.e.attrs.mode);
    const shot = read && (seen?.e.attrs.shot === true || mode === 'image');
    const screen = i18next.t(read ? 'trace:steps.readScreen' : 'trace:steps.screenNotRead');
    const assembled = first('context.assembled');
    const ctxItems = Array.isArray(assembled?.e.attrs.items) ? (assembled.e.attrs.items as Array<Record<string, unknown>>) : [];
    const kinds = [...new Set(ctxItems.map((i) => nonEmptyString(i.type)).filter((t): t is string => t !== null))];
    const sum: Part[] = [];
    if (mems.length > 0) sum.push(...rich(i18next.t('trace:steps.memsCited', { count: mems.length })));
    if (app) sum.push(...(sum.length ? [d(' │ ')] : []), { t: title ? i18next.t('trace:steps.readAppTitle', { app, title }) : i18next.t('trace:steps.readApp', { app }) }, d(` │ ${shot ? i18next.t('trace:steps.withShot') : i18next.t('trace:steps.textOnly')}`));
    else if (seen) sum.push(...(sum.length ? [d(' │ ')] : []), { t: screen }, ...(read ? [d(` │ ${shot ? i18next.t('trace:steps.withShot') : i18next.t('trace:steps.textOnly')}`)] : []));
    else if (sum.length === 0) sum.push(d(ctxItems.length ? i18next.t('trace:steps.injected', { count: ctxItems.length }) : i18next.t('trace:steps.noObservation')));
    else sum.push(d(` │ ${i18next.t('trace:steps.noObservation')}`));
    const kv: Step['kv'] = [];
    if (seen) kv.push([i18next.t('trace:steps.kv.observation'), [{ t: app ?? screen }, ...(title ? [{ t: ` — ${title}` }] : []),
      d(`${read ? ` │ ${shot ? i18next.t('trace:steps.textAndShot') : i18next.t('trace:steps.textOnly')}` : ''} │ ${nonEmptyString(seen.e.attrs.state) ?? ''}`)]]);
    if (ctxItems.length) kv.push([i18next.t('trace:steps.kv.ctxItems'), [{ t: i18next.t('trace:steps.items', { count: ctxItems.length }) }, ...(kinds.length ? [d(` │ ${kinds.join(i18next.t('trace:steps.listSep'))}`)] : [])]]);
    steps.push({
      id: 'ctx', icon: 'ctx', name: i18next.t('trace:steps.name.ctx'), sub: false, t0: ctxSpan?.t0 ?? 0, dur: ctxSpan ? ctxSpan.end - ctxSpan.t0 : 0, st: ctx.some((x) => x.e.status === 'failed') ? 'fail' : 'ok',
      sum, kv, mems: [...mems, ...learned.map((f) => ({ ...f, fresh: true }))],
    });
  }

  const judged = first('judge.decided');
  const gate = first('gate.decided');
  if (judged || gate) {
    const s = span(of('judge.decided', 'gate.decided'))!;
    const answers = Array.isArray(judged?.e.attrs.answers) ? (judged.e.attrs.answers as Array<Record<string, unknown>>) : [];
    const rows = answers.map((a) => ({ label: judgeName(String(a.id)), p: finiteNumber(a.prob) ?? 0, on: a.value === true || a.value === 'yes' }));
    const pick = rows.find((r) => r.on);
    const sum: Part[] = pick ? [{ t: `${pick.label} ` }, { t: pick.p.toFixed(2), k: 'b' }, d(rows.filter((r) => r !== pick).map((r) => ` │ ${r.label} ${r.p.toFixed(2)}`).join(''))] : [];
    if (gate) sum.push(...(sum.length ? [d(' │ ')] : []), { t: gate.e.attrs.speak === false ? i18next.t('trace:steps.gateBlocked') : i18next.t('trace:steps.gatePassed') }, ...(nonEmptyString(gate.e.attrs.reason) ? [d(` │ ${nonEmptyString(gate.e.attrs.reason)}`)] : []));
    steps.push({
      id: 'judge', icon: 'judge', name: i18next.t('trace:steps.name.judge'), sub: false, t0: s.t0, dur: s.end - s.t0, st: gate?.e.status === 'blocked' ? 'skip' : 'ok', sum,
      kv: [...(nonEmptyString(judged?.e.attrs.backend) ? [[i18next.t('trace:steps.kv.judgeEngine'), [{ t: String(judged!.e.attrs.backend) }]] as [string, Part[]]] : [])],
      ...(rows.length ? { judge: rows } : {}),
    });
  }

  // 想 and the tool calls and approvals in it.
  const fin = first('model.finished');
  const fa = fin?.e.attrs;
  const tin = finiteNumber(fa?.input_tokens), tout = finiteNumber(fa?.output_tokens);
  const cache = finiteNumber(fa?.cache_read_tokens) ?? finiteNumber(fa?.cached_tokens);
  const cost = finiteNumber(fa?.cost_usd);
  const stop = nonEmptyString(fa?.stop_reason);
  const finModel = nonEmptyString(fa?.model);
  const model = of('model.');
  const mSpan = span(model);
  const tools = of('tool.started', 'tool.settled');
  const asks = of('approval.opened', 'approval.decided', 'approval.retired');
  const ledger = receipts(items);
  const subs: Step[] = [];
  const calls = [...new Set(tools.map((x) => nonEmptyString(x.e.attrs.call_id) ?? ''))];
  // A call's ledger receipt: the n-th call of a tool takes that tool's n-th receipt.
  const seenTool = new Map<string, number>();
  calls.forEach((id, i) => {
    const mine = tools.filter((x) => (nonEmptyString(x.e.attrs.call_id) ?? '') === id);
    const s = span(mine)!;
    const settled = mine.find((x) => x.e.kind === 'tool.settled');
    const tool = nonEmptyString(mine[0]?.e.attrs.tool) ?? i18next.t('trace:steps.tool');
    const outcome = nonEmptyString(settled?.e.attrs.outcome);
    const raw = nonEmptyString(settled?.e.attrs.error_code);
    const unasked = raw && isIn(UNASKED, raw) ? i18next.t(`trace:steps.unasked.${raw}`) : null;
    const code = unasked ? null : raw;
    const nth = seenTool.get(tool) ?? 0;
    seenTool.set(tool, nth + 1);
    const rec = ledger.filter((r) => r.call.name === tool)[nth];
    const out = rec?.result?.text || rec?.result?.summary || '';
    const st: StepSt = outcome === 'failed' ? 'fail' : outcome === 'waiting_user' ? 'wait' : !settled ? (open ? 'run' : 'ok') : 'ok';
    subs.push({
      id: `tool-${id || i}`, icon: 'tool', name: toolName(tool), sub: true, t0: s.t0, dur: s.end - s.t0, st,
      sum: [m(tool), ...(rec?.call.summary ? [d(` │ ${rec.call.summary}`)] : []), ...(unasked ? [d(` │ ${unasked}`)] : code ? [d(' │ '), m(code)] : !settled && open ? [d(` │ ${i18next.t('common:status.working')}`)] : [])],
      kv: code ? [[i18next.t('trace:steps.kv.error'), [m(code)]]] : [],
      ...(out ? { raw: { label: st === 'fail' ? i18next.t('trace:steps.toolOutputFailed') : i18next.t('trace:steps.toolOutput'), lines: lines(out), ...(st === 'fail' ? { open: true } : {}) } } : {}),
    });
  });
  if (tools.length === 0) {
    for (const { call, result } of ledger) {
      const t0 = secToMs(call.created_at) - start;
      const failed = /\bfailed\b/i.test(result?.summary ?? '') || result?.status === 'failed' || call.status === 'failed';
      const running = call.status === 'started' || call.status === 'in_progress';
      const out = result?.text || result?.summary || '';
      subs.push({
        id: `item-${call.item_id}`, icon: 'tool', name: toolName(call.name ?? i18next.t('trace:steps.tool')), sub: true, t0: Math.max(0, t0), dur: running ? 0 : Math.max(0, secToMs(call.updated_at - call.created_at)),
        st: failed ? 'fail' : running ? 'run' : 'ok',
        sum: [m(call.name ?? i18next.t('trace:steps.tool')), ...(call.summary ? [d(` │ ${call.summary}`)] : [])], kv: [],
        ...(out ? { raw: { label: i18next.t('trace:steps.toolOutput'), lines: lines(out), ...(failed ? { open: true } : {}) } } : {}),
      });
    }
  }
  const asked = [...new Set(asks.map((x) => nonEmptyString(x.e.attrs.request_id) ?? ''))];
  for (const id of asked) {
    const mine = asks.filter((x) => (nonEmptyString(x.e.attrs.request_id) ?? '') === id);
    const opened = mine.find((x) => x.e.kind === 'approval.opened');
    const done = mine.find((x) => x.e.kind !== 'approval.opened');
    const t0 = opened?.at ?? done!.at;
    const wait = done ? done.at - t0 : Math.max(0, row.duration_ms - t0);
    const tool = nonEmptyString(mine[0]?.e.attrs.tool);
    const decision = nonEmptyString(done?.e.attrs.decision) ?? nonEmptyString(done?.e.attrs.reason);
    const by = nonEmptyString(done?.e.attrs.by);
    const [name, st]: [string, StepSt] = !done ? [i18next.t('trace:steps.ask.pending'), 'wait'] : done.e.kind === 'approval.retired' ? [i18next.t('trace:steps.ask.retired'), 'skip']
      : decision === 'deny' ? [i18next.t('trace:steps.ask.denied'), 'fail'] : [i18next.t('trace:steps.ask.allowed'), 'ok'];
    const chose = decision === 'allow' ? i18next.t('trace:steps.ask.choseAllow') : decision === 'allow_session' ? i18next.t('trace:steps.ask.choseAllowSession')
      : decision === 'deny' ? i18next.t('trace:steps.ask.choseDeny') : decision ?? i18next.t('trace:steps.ask.retired');
    subs.push({
      id: `ask-${id}`, icon: 'shield', name, sub: true, t0, dur: wait, st,
      sum: [...(tool ? [m(tool)] : [{ t: i18next.t('trace:steps.ask.oneAction') }]), d(` │ ${done ? chose : i18next.t('trace:steps.ask.toConfirm')}`)],
      kv: [[i18next.t('trace:steps.kv.decision'), [{ t: decision ?? i18next.t('trace:steps.ask.undecided') }]],
        ...(by ? [[i18next.t('trace:steps.kv.actedVia'), [{ t: i18next.t(by === 'card' ? 'trace:steps.ask.viaCard' : by === 'drop_scope' ? 'trace:steps.ask.viaDrop' : 'trace:steps.ask.viaDialog') }]] as [string, Part[]]] : []),
        [i18next.t('trace:steps.kv.waited'), [{ t: formatMs(wait) }]]],
    });
  }
  subs.sort((a, b) => a.t0 - b.t0);
  if (mSpan || subs.length) {
    const t0 = mSpan?.t0 ?? subs[0]!.t0;
    const end = Math.max(mSpan?.end ?? 0, ...subs.map((s) => s.t0 + s.dur), open && !fin ? row.duration_ms : 0);
    const firstTok = first('model.first_token');
    const failed = model.some((x) => x.e.status === 'failed');
    const name = finModel ?? nonEmptyString(first('model.started')?.e.attrs.model);
    const toolN = subs.filter((s) => s.icon === 'tool').length;
    const askN = subs.filter((s) => s.icon === 'shield').length;
    const sum: Part[] = failed
      ? [{ t: i18next.t('trace:steps.model.noResult') }, ...(stop ? [d(' │ '), m(stop)] : [])]
      : open && !fin
        ? [{ t: i18next.t('trace:steps.model.reasoning') }, ...(toolN ? [d(` │ ${i18next.t('trace:steps.model.toolsCalledSoFar', { count: toolN })}`)] : [])]
        : [{ t: toolN ? i18next.t('trace:steps.model.toolsCalled', { count: toolN }) : i18next.t('trace:steps.model.reply') },
          ...(askN ? [d(` │ ${i18next.t('trace:steps.model.asks', { count: askN })}`)] : toolN ? [] : [d(` │ ${i18next.t('trace:steps.model.noTools')}`)]),
          ...(stop ? [d(` │ ${i18next.t('trace:steps.model.stopLead')}`), m(stop)] : [])];
    const n = (v: number) => v.toLocaleString(intlLocale());
    const kv: Step['kv'] = [];
    const kernel = nonEmptyString(first('model.started')?.e.attrs.kernel);
    if (name) kv.push([i18next.t('trace:steps.kv.model'), [{ t: name }, ...(kernel ? [d(` │ ${KERNEL_LABEL[kernel] ?? kernel}`)] : [])]]);
    if (tin != null) kv.push(['token', [{ t: i18next.t('trace:steps.model.tokens', { in: n(tin), out: n(tout ?? 0) }) }, ...(cache != null ? [d(` │ ${i18next.t('trace:steps.model.cache', { n: n(cache) })}`)] : [])]]);
    if (stop) kv.push([i18next.t('trace:steps.kv.stop'), [m(stop)]]);
    if (firstTok) kv.push([i18next.t('trace:steps.kv.firstToken'), [{ t: formatMs(firstTok.at) }]]);
    kv.push([i18next.t('trace:steps.kv.cost'), [{ t: cost == null ? '—' : `$${cost.toFixed(3)}` }]]);
    steps.push({
      id: 'model', icon: 'kernel', name: i18next.t('trace:steps.name.model'), sub: false, t0, dur: Math.max(0, end - t0), st: failed ? 'fail' : open && !fin ? 'run' : 'ok', sum, kv,
      ...(firstTok ? { ttft: firstTok.at } : {}),
    });
    steps.push(...subs);
  }

  const said = of('line.parsed', 'ui.first_text');
  if (said.length) {
    const s = span(said)!;
    const text = said.map((x) => textOf(x.e)).find((t) => t !== null) ?? null;
    steps.push({
      id: 'line', icon: 'say', name: i18next.t('trace:steps.name.line'), sub: false, t0: s.t0, dur: s.end - s.t0, st: 'ok',
      sum: text ? [{ t: lines(text)[0] ?? '' }] : [d(i18next.t('trace:steps.lineNoText'))], kv: [],
      ...(text ? { raw: { label: i18next.t('trace:steps.lineRaw'), lines: lines(text) } } : {}),
    });
  }

  const voice = of('speech.', 'playback.');
  if (voice.length) {
    const s = span(voice)!;
    // Each clause is its own speech_id with its own playback.ended.
    const sid = (x: At) => nonEmptyString(x.e.attrs.speech_id);
    const reqs = voice.filter((x) => x.e.kind === 'speech.requested');
    const audio = first('speech.first_audio');
    const req = (audio && reqs.find((r) => sid(r) === sid(audio))) ?? reqs[0];
    const cut = first('playback.interrupted');
    const degraded = first('playback.degraded');
    const done = new Set(voice.filter((x) => x.e.kind === 'playback.ended' && x.e.status === 'ok').map(sid));
    // On an open turn more clauses can still be requested until line.parsed.
    const closed = !open || evs.some((x) => x.e.kind === 'line.parsed' && x.e.status === 'ok');
    const ended = closed && (reqs.length ? reqs.every((r) => done.has(sid(r))) : first('playback.ended') != null);
    const failed = voice.some((x) => x.e.status === 'failed');
    steps.push({
      id: 'tts', icon: 'voice', name: i18next.t('trace:steps.name.tts'), sub: false, t0: s.t0, dur: s.end - s.t0, st: failed ? 'fail' : cut ? 'cut' : 'ok',
      sum: [
        ...(audio && req ? rich(i18next.t('trace:steps.tts.firstAudio', { ms: formatMs(audio.at - req.at) })) : [{ t: i18next.t('trace:steps.tts.requested') }]),
        d(` │ ${cut ? i18next.t('trace:steps.tts.cut', { reason: nonEmptyString(cut.e.attrs.reason) ?? '' }) : ended ? i18next.t('trace:steps.tts.ended')
          : open ? i18next.t('trace:steps.tts.playing') : i18next.t('trace:steps.tts.noEnd')}`),
        ...(degraded ? [d(` │ ${nonEmptyString(degraded.e.attrs.reason) ?? i18next.t('trace:steps.tts.degraded')}`)] : []),
      ],
      kv: [],
    });
  }

  const moved = of('motion.', 'behavior.');
  if (moved.length) {
    const s = span(moved)!;
    // One turn can dispatch several behaviors: each has its own last receipt, and a refused one is the one shown.
    const last = new Map<string, At>();
    for (const x of evs) if (x.e.kind === 'behavior.receipt') last.set(nonEmptyString(x.e.attrs.behavior_id) ?? '', x);
    const phaseOf = (x: At) => nonEmptyString(x.e.attrs.phase);
    const finals = [...last.values()];
    const refused = finals.find((x) => phaseOf(x) === 'rejected' || phaseOf(x) === 'blocked');
    const receipt = refused ?? finals.find((x) => phaseOf(x) === 'cancelled' || phaseOf(x) === 'interrupted') ?? finals.at(-1);
    const bid = receipt ? nonEmptyString(receipt.e.attrs.behavior_id) : null;
    const clip = refused ? null : moved.filter((x) => bid == null || nonEmptyString(x.e.attrs.behavior_id) === bid).map((x) => nonEmptyString(x.e.attrs.clip)).find((c) => c !== null) ?? null;
    const kind = nonEmptyString(receipt?.e.attrs.behavior_type) ?? moved.map((x) => nonEmptyString(x.e.attrs.behavior_type)).find((c) => c !== null) ?? null;
    const phase = receipt ? phaseOf(receipt) : null;
    const bad = refused != null || moved.some((x) => x.e.status === 'failed');
    steps.push({
      id: 'motion', icon: 'motion', name: i18next.t('trace:steps.name.motion'), sub: false, t0: s.t0, dur: s.end - s.t0, st: bad ? 'fail' : phase === 'cancelled' || phase === 'interrupted' ? 'cut' : 'ok',
      sum: [...(clip ? [m(clip)] : kind ? [m(kind)] : [{ t: i18next.t('trace:steps.name.motion') }]), ...(phase ? [d(` │ ${isIn(PHASE, phase) ? i18next.t(`trace:steps.phase.${phase}`) : phase}`)] : []), ...(nonEmptyString(receipt?.e.attrs.reason) ? [d(` │ ${nonEmptyString(receipt!.e.attrs.reason)}`)] : [])],
      kv: [],
    });
  }

  const settled = evs.findLast((x) => x.e.kind === 'turn.settled');
  const total = Math.max(row.duration_ms, ...steps.map((s) => s.t0 + s.dur), 1);
  return {
    steps,
    total,
    ttft: steps.find((s) => s.ttft != null)?.ttft ?? null,
    tokens: tin != null ? { in: tin, out: tout ?? 0, cache, write: finiteNumber(fa?.cache_write_tokens) } : null,
    cost,
    model: finModel ?? row.model ?? null,
    stop,
    code: nonEmptyString(settled?.e.attrs.error_code) ?? row.error_code ?? null,
    input: inText,
    events,
  };
}

const PHASE = ['accepted', 'running', 'completed', 'cancelled', 'interrupted', 'rejected', 'blocked'] as const;

/** The longest top-level step that did not fail (not 收到): drawn in the accent colour. */
export const longestOf = (steps: readonly Step[]) => steps.filter((s) => !s.sub && s.st !== 'fail' && s.id !== 'in').reduce<Step | null>((a, s) => (!a || s.dur > a.dur ? s : a), null);
