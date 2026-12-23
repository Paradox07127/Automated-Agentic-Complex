// Browser-preview data of `stack.html#/bubble` (`demo=speech|stack|talk|long|thought|offer|reminder|done|error|look|usage|confirm|confirm-danger|drop|voice|mic|voice-base|voice-base-failed|loading|queue|hidden`,
// `mode=input`, with `demo=comm` for a 通讯窗 two rounds in, `demo=comm-plugin` for her answer to a plug-in action); native never reads it.
import type { StackPayload } from '../../../bridge';
import { appNow } from '../../../bridge/clock';
import i18next from '../../../i18n';
import type { useComm } from '../comm/useComm';
import { saidBar, type CommEntry } from './useQuickInput';
import type { TalkRow } from './useTalkLog';
import { pageQuery } from '../../../ui/pageQuery';

type Obj = Record<string, unknown>;
type Card = StackPayload['cards'][number];

const MIN = 60_000;
const THOUGHT = { id: 'd-bubble-thought', text: '测试又红了，像是同一个超时。', offer: '帮我看看', reply: '好，帮我看看报错', reason: 'error', at: 0, session_id: null };
const LONG_OFFER = '要我等门禁和候选库通过后，接着构建替换测试包吗？';

/** The fake presence four minutes into her run, with a thought for `thought` and `offer` only. */
export function bubblePresence(raw: unknown, demo?: string | null): unknown {
  if (window.agenticComplex || !raw || typeof raw !== 'object') return raw;
  const p = raw as Obj;
  const at = typeof p.sampled_at === 'number' ? p.sampled_at : Date.now() / 1000;
  const thought = demo === 'offer' ? { ...THOUGHT, offer: LONG_OFFER } : demo === 'thought' ? THOUGHT : null;
  const ritual = demo === 'offer' ? { kind: 'report', since: at - 60 } : p.ritual;
  return { ...p, thought, ritual, role: { ...(p.role as Obj), doing: '正在执行 swift test', since: at - 4 * 60 } };
}

function approval(now: number, dangerous = false): Card {
  return {
    id: 'bubble-a1',
    kind: 'approval',
    at: now - 2 * MIN,
    session: 'terminal',
    task_id: null,
    item: {
      id: 'bubble-a1', kind: 'approval', task_id: null, title: i18next.t('features:approval.titleFallback'), source: 'Codex │ 补桌面叠卡的设计说明', since: now - 2 * MIN,
      generation: 1, approval_kind: 'tool', agent: 'codex', display_session: 'bubble-s1', session_id: 'bubble-s1', tool: 'Bash',
      cmd: 'rm -rf build/ && swift build', cwd: '~/Endfield', dangerous,
      ...(dangerous ? { danger_rule: 'rm_recursive' } : {}), options: ['allow', 'deny'], session_scope: null,
      dispatch: null, status: 'pending', window_s: 55, seconds_left: 48, fetched_at: now,
    },
  };
}

/**
 * The cards the bubble reads instead of the fake stack's: a due reminder, a result, a failed task, a 屏幕识读 receipt, an
 * approval, a dropped text, a listening voice hint, a denied microphone or a failed avatar, one per demo; none otherwise.
 */
export function bubbleCards(demo: string | null): StackPayload | null {
  if (window.agenticComplex) return null;
  const now = Date.now();
  const cards: Partial<Record<string, Card>> = {
    reminder: { id: 'rem-d1', kind: 'notice', variant: 'reminder', at: now - MIN, title: '16:00 组会：带上周报', commitment_id: 'd1', commitment_revisions: { d1: 2 } },
    done: { id: 'done-d1', kind: 'notice', variant: 'done', at: now, title: '桌面叠卡的设计说明补好了，三处截图已更新。', task_id: null },
    // `board=1`: the design board's two pickup toasts.
    ...(pageQuery().get('board') === '1' && {
      reminder: { id: 'rem-d1', kind: 'notice', variant: 'reminder', at: now - MIN, title: '交报销单', body: '还有 28 分钟', commitment_id: 'd1', commitment_revisions: { d1: 2 } },
      done: { id: 'done-d1', kind: 'notice', variant: 'done', at: now, title: '2026-W44 周报.md', body: '第二版写好了，等你复核', task_id: null },
    }),
    error: { id: 'err-d1', kind: 'error', at: now, task_id: 't-d1', title: '构建替换测试包', reason: 'swift build 在 HostLink 处失败：缺少 import' },
    voice: { id: 'voice-hint', kind: 'notice', variant: 'voice', at: now, phase: 'listening', title: '正在录音', elapsed_s: 3 },
    mic: { id: 'voice-hint', kind: 'notice', variant: 'voice', at: now, phase: 'mic_denied', title: '麦克风被拒', text: 'Agentic Complex 没有麦克风权限，按住说话用不了' },
    'voice-base': { id: 'voice-base', kind: 'notice', variant: 'voice', at: now, phase: 'downloading', title: '首次使用需下载语音合成模型', text: '下载完成前以文字回复', fraction: 0.4 },
    'voice-base-failed': { id: 'voice-base', kind: 'notice', variant: 'voice', at: now, phase: 'download_failed', title: '语音合成模型下载失败', text: '网络下载失败' },
    loading: { id: 'avatar-loading', kind: 'notice', variant: 'loading', at: now, phase: 'failed', title: '角色进程没能启动' },
    look: { id: `look-${now}`, kind: 'notice', variant: 'look', at: now, title: '已识读：Xcode — AppDelegate.swift' },
    usage: { id: 'usage-d1', kind: 'notice', variant: 'usage', at: now, title: '今日费用 $4.12 / $5.00，已到上限的 82%' },
    // ConfirmCard counts down on the page clock, which the fake bridge pins.
    confirm: approval(appNow()),
    'confirm-danger': approval(appNow(), true),
    drop: { id: 'drop-d1', kind: 'notice', variant: 'drop', at: now, title: '拖给角色', truncated: false, items: [{ kind: 'text', text: '据点之间的物流线路在高峰时段会出现拥堵，建议错峰调度。' }] },
  };
  // `queue`: a due reminder and a result at once, while her reply streams (`bubbleLine`).
  if (demo === 'queue') return { now, cards: [cards.reminder!, cards.done!], history: [] };
  const card = demo ? cards[demo] : undefined;
  return { now, cards: card ? [card] : [], history: [] };
}

/** `comm`'s first answer, over eight lines of the 通讯窗. */
const COMM_LONG = [
  '构建时发现 tokens.css 第 41 行的声明少了结尾的分号。',
  'CSS 把下一条声明当成了同一条的值，整段吞掉，所以从 --ef-hud-band 往后的变量全都没有生效。',
  '浏览器不会为这种错误报错，只会静默丢弃，看起来就像变量没定义。',
  '我对比了上一次通过的提交，这一行是昨天整理颜色时改的，其余地方没有变化。',
  '通讯窗和设置页都用到了这些颜色。我会把窗口缩到最窄，检查长标题会不会把右边的按钮挤出去。',
  '然后我会切换深浅两种背景，确认文字都能看清，按钮也都能点到。',
].join('');

/** `comm`'s log: two rounds, a long answer, and the last one still streaming; `comm-plugin`'s: 截图翻译's answer. */
export function commLog(demo: string | null): CommEntry[] | undefined {
  if (window.agenticComplex) return undefined;
  if (demo === 'comm-plugin') {
    const said = saidBar('d-comm-p1', '第 3 章 初始设置：用之前先接上附带的电源适配器。电源灯变绿后，按住设置键 3 秒。');
    return [{ kind: 'her', of: 'line', bar: { ...said, plugin: 'alice.screenshot-translate.translate' }, at: 0 }];
  }
  if (demo !== 'comm') return undefined;
  // `board=1`: the design board's 通讯浮窗.
  if (pageQuery().get('board') === '1') {
    return [
      { kind: 'her', of: 'line', bar: saidBar('d-comm-b1', '构建失败在 HostLink.swift，少了一个 retry 方法。'), at: 0 },
      { kind: 'her', of: 'line', bar: saidBar('d-comm-b2', '要我查一下是哪次提交删掉的吗？'), at: 0 },
      { kind: 'you', id: 1, text: '查一下' },
    ];
  }
  return [
    { kind: 'you', id: 1, text: '构建为什么失败了？' },
    { kind: 'her', of: 'line', bar: saidBar('d-comm-1', COMM_LONG), at: 0 },
    { kind: 'you', id: 2, text: '补上分号就够了吗？' },
    { kind: 'her', of: 'line', bar: { ...saidBar('d-comm-2', '够了。补上之后我会先打开通讯窗，'), phase: 'streaming' }, at: 0 },
  ];
}

/**
 * The talk a demo starts with: for `talk` two lines of hers, a thought and the user's answer before her newest line, for
 * `long` a line of hers with a list and the user's question before her long answer, for `hidden` her line before the subtitle's.
 */
export function bubbleTalk(demo: string | null): TalkRow[] | undefined {
  if (window.agenticComplex) return undefined;
  const at = Date.now() - 40_000;
  if (demo === 'talk') {
    return [
      { kind: 'her', of: 'line', bar: saidBar('d-talk-1', '我看了你的终端，构建失败在第 42 行。'), at },
      { kind: 'her', of: 'line', bar: saidBar('d-talk-2', 'tokens.css 少了一个分号，后面的变量全被吞掉了。'), at },
      { kind: 'her', of: 'thought', bar: saidBar('d-talk-3', '要不要顺手补上？先问一句。'), at },
      { kind: 'you', id: 'you:d1', text: '帮我补上吧', at },
    ];
  }
  if (demo === 'long') {
    return [
      { kind: 'her', of: 'line', bar: saidBar('d-long-1', '同步慢的原因找到了：**每次都拉全量**，\n- 列表 1200 条\n- 每条带完整附件'), at },
      { kind: 'you', id: 'you:dl', text: '那换哪种同步好？对比一下', at },
    ];
  }
  if (demo === 'hidden') return [{ kind: 'her', of: 'line', bar: saidBar('d-hidden-0', '构建停在 tokens.css 第 41 行。'), at }];
  return undefined;
}

/**
 * The line a demo plays: her reply for `speech` and `queue`, and for `hidden` as a subtitle; for `stack` two more of hers
 * after it, all in one batch with `still`; for `talk` her newest line under the talk `bubbleTalk` starts with; for `long`
 * her answer with a table and a list under that talk.
 */
export function bubbleLine(demo: string | null): Parameters<typeof useComm>[0] {
  if (window.agenticComplex) return null;
  if (demo === 'stack' || demo === 'talk' || demo === 'long') return demo;
  return demo === 'speech' || demo === 'queue' || demo === 'hidden' ? 'reply' : null;
}
