import type { StreamEvent, Unsubscribe } from '../../../bridge';

// Scripted `/feed` events for screenshots (the bubble plays `reply` for `#/bubble?demo=speech|hidden`); `still=1` delivers them all at once.

const COMM_DEMOS = ['reply', 'stack', 'talk', 'long'] as const;
export type CommDemo = (typeof COMM_DEMOS)[number];

type Line = Record<string, unknown>;

const REPLY = '我看了你的终端，构建失败在第 42 行：tokens.css 里少了一个分号，后面的变量全被吞掉了。补上之后重新跑一次就好。';

const line = (id: string, text: string, extra: Line = {}): Line => ({
  line_id: id,
  text_delta: text,
  final: false,
  cancelled: false,
  error: null,
  run_id: null,
  lane: 'character',
  reason: null,
  ...extra,
});

/** A line streamed in pieces of `step` characters, then its final event. */
function streamed(id: string, text: string, extra: Line = {}, step = 3): Line[] {
  const chars = [...text];
  const parts: Line[] = [];
  for (let i = 0; i < chars.length; i += step) parts.push(line(id, chars.slice(i, i + step).join(''), extra));
  return [...parts, line(id, '', { ...extra, final: true })];
}

/** A `turn_accepted` event; `event` names it for `playDemo`, which sends every other entry as a `line`. */
const accepted = (id: string): Line => ({ event: 'turn_accepted', line_id: id, conversation_id: null, source: 'text', trace_id: `t-${id}`, side: false });

function script(demo: CommDemo): Line[] {
  switch (demo) {
    case 'reply':
      return [accepted('d-reply'), ...streamed('d-reply', REPLY)];
    case 'stack':
      return [
        ...streamed('d-reply', REPLY),
        ...streamed('d-look', '你终端里又跑了一遍，这次过了。', { reason: { code: 'long_dwell', kind: 'comment', text: '你在这个窗口停了 12 分钟' } }),
        ...streamed('d-ask', '要我顺手把这次的改动整理成提交说明吗？', { reason: { code: 'long_dwell', kind: 'comment', text: '构建刚通过' } }),
      ];
    case 'talk':
      return streamed('d-talk-4', '好，补好了，正在重跑。', { reason: { code: 'long_dwell', kind: 'comment', text: '你在这个窗口停了 12 分钟' } });
    case 'long':
      return streamed('d-long-3', "三种同步方案我对比了一下：\n| 方案 | 延迟 | 断网时 | 要改的地方 |\n| --- | --- | --- | --- |\n| 轮询 | 约 5 秒 | 照常，恢复后补齐 | 只改客户端 |\n| 长连接 | 不到 1 秒 | 断开后要重连 | 客户端和服务端 |\n| 推送通知 | 1–3 秒 | 丢消息要补拉 | 加推送服务 |\n\n我建议先用**长连接**：\n- 延迟最低，实时协作最需要这个\n- 重连逻辑现成的库就有\n\n轮询留着做兜底，断网恢复时补一次全量。", {}, 40);
  }
}

/** Plays a demo as `/feed` events, one piece every 60 ms; `still` sends them all now. */
export function playDemo(demo: CommDemo, still: boolean, onEvent: (e: StreamEvent) => void): Unsubscribe {
  const events = script(demo).map(({ event, ...d }, i) => ({ event: typeof event === 'string' ? event : 'line', id: String(i + 1), data: JSON.stringify(d) }));
  if (still) {
    let live = true;
    queueMicrotask(() => live && events.forEach(onEvent));
    return () => void (live = false);
  }
  let i = 0;
  const t = setInterval(() => {
    const e = events[i++];
    if (e) onEvent(e);
    else clearInterval(t);
  }, 60);
  return () => clearInterval(t);
}
