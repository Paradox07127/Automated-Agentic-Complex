// The conversations of the chat page's mock.
import type { WireConversation, WireTurn } from '../../domain/wire';
import { atS, DAY } from './clock';
import { CHARACTER, F1, F4, T1 } from './ids';
import { wireTurn } from './wire/chat';
import { WIRE_FACTS } from './wire/memory';
import { WIRE_WORK } from './wire/work';

export const S1 = 'c5a1e0f9d8c7b6a5f4e3d2c1b0a9f8e7';

const factText = (id: string) => WIRE_FACTS.find((f) => f.fact_id === id)!.text;

/** `GET /conversations/{C1}/turns` (oldest first); turn ids match the `/trace/turns` rows, the 14:20 proactive line has none. */
export const C1_TURNS: WireTurn[] = [
  wireTurn(401, 'tr8', 'text', '帮我整理这周的提交，出一份周报，放到 ~/Documents/周报。', '好，我先看这周 demo-app 仓库的提交记录，再按目录归到项目里。', atS(14, 14), atS(14, 14, 12)),
  wireTurn(402, 'turn-c1-p20', 'proactive', '', '第一版按日期排好了，放在 ~/Documents/周报/2026-W44 周报.md。', atS(14, 20, 31), atS(14, 20, 34)),
  { ...wireTurn(403, 'tr7', 'text', '按项目分组，不要按日期。', '改好了：Companion 58 条、agentd 41 条、渲染管线 29 条、其他 14 条。v2 已交付，待复核。我接着生成提交统计表。', atS(14, 25, 51), atS(14, 26)), learned: [{ id: F1, text: factText(F1) }], used: [{ id: F4, text: factText(F4) }], files: WIRE_WORK.find((w) => w.id === T1)!.files.map(({ opened: _, ...f }) => f) },
  wireTurn(404, 'tr3', 'text', '顺便查下 HostLink 断线是哪次提交引入的？', '初步看是 10-27 那组改 HostLink 心跳超时的提交。现在前台正在运行周报任务，我只读看了提交记录；要细查的话，等周报结束后可以开一个任务。', atS(14, 29, 40), atS(14, 29, 46)),
];

export const SPARSE_CONV: WireConversation = { id: S1, character_id: CHARACTER, title: 'HostLink 早上', pinned: false, archived: false, revision: 1, created_at: atS(10, 2), updated_at: atS(11, 6), turn_count: 4, pilot: null, active: true, preview: '嗯，记下了：重连超时先保持 1.5 秒。' };

export const SPARSE_TURNS: WireTurn[] = [
  wireTurn(501, 'turn-s1-1', 'text', '早，今天先排查 HostLink 的断线。', '早。昨晚 23:40 之后断过两次，日志我留着，要看的时候叫我。', atS(10, 2, 15), atS(10, 2, 18)),
  wireTurn(502, 'turn-s1-2', 'proactive', '', '你在 Xcode 里待了 45 分钟了，起来走两步？', atS(10, 48, 40), atS(10, 48, 42)),
  wireTurn(503, 'turn-s1-3', 'text', 'HostLink 重连超时现在是多少？', '1.5 秒，在 HostLink.swift 第 212 行。', atS(11, 5, 20), atS(11, 5, 23)),
  { ...wireTurn(504, 'turn-s1-4', 'text', '好，先不改。', '嗯，记下了：重连超时先保持 1.5 秒。', atS(11, 6, 2), atS(11, 6, 4)), learned: [{ id: F4, text: factText(F4) }] },
];

/** A topic with bold, a list, inline code, a drawn picture and a link. */
export const MEETUP = 'ca0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d';

/** A training-ground sketch drawn for the demo; `(` `)` are escaped so the markdown link target stays whole. */
const SCENE = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 400"><defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#8fb9c9"/><stop offset=".6" stop-color="#d9d2bd"/><stop offset="1" stop-color="#b9a884"/></linearGradient><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6b6a5c"/><stop offset="1" stop-color="#3c3b34"/></linearGradient></defs><rect width="680" height="400" fill="url(#s)"/><path d="M0 230l90-60 70 40 110-90 120 100 80-50 210 70v160H0z" fill="#7c8a8c" opacity=".6"/><path d="M0 270l140-40 160 30 180-50 200 40v150H0z" fill="url(#g)"/><g fill="#2c2d2a"><rect x="410" y="170" width="120" height="100"/><rect x="420" y="140" width="24" height="30"/><rect x="540" y="200" width="60" height="70"/></g><rect x="410" y="250" width="120" height="8" fill="#fff100"/><g fill="#161616"><circle cx="300" cy="300" r="7"/><rect x="295" y="306" width="10" height="22"/><circle cx="326" cy="304" r="6"/><rect x="321" y="309" width="10" height="19"/><circle cx="350" cy="302" r="6.5"/><rect x="345" y="308" width="10" height="20"/></g></svg>',
).replace(/\(/g, '%28').replace(/\)/g, '%29')}`;

const HANDBOOK = 'https://yinglong.example.org/handbook/new-members?season=2026-winter';

export const MEETUP_TURNS: WireTurn[] = [
  wireTurn(601, 'turn-meet-1', 'proactive', '', '咳咳，你在吗？', atS(13, 58), atS(13, 58, 3)),
  wireTurn(602, 'turn-meet-2', 'text', '嗯，我看到消息了。怎么了吗？', '应龙特勤队最近又有一批新队员来报到了，谈老让我抽个空去和他们见个面。\n\n特勤队刚成立时我答应过谈老，尽量对那些小辈们好一点。这回再逃，该挨她训了。\n\n你有空的话，陪我走一趟吧。', atS(13, 59), atS(13, 59, 6)),
  wireTurn(603, 'turn-meet-3', 'text', '可以啊，最近刚好没那么忙。', `真的？还算你有良心！\n\n我把场地和安排发你看看：\n- **时间**：周三下午三点\n- **地点**：三号训练场，见下图\n- 带上 \`新队员名单\`，到了先点名\n\n![三号训练场](${SCENE})\n\n入队须知在 [这里](${HANDBOOK})。`, atS(14, 0), atS(14, 0, 9)),
  wireTurn(604, 'turn-meet-4', 'proactive', '', '去了可不能白去啊，你得给我出点主意，该说点什么做点什么来鼓励鼓励那些年轻人。', atS(14, 2), atS(14, 2, 4)),
];

export const MEETUP_CONV: WireConversation = { id: MEETUP, character_id: CHARACTER, title: '应龙特勤队见面会', pinned: false, archived: false, revision: 1, created_at: atS(13, 58), updated_at: atS(14, 2, 4), turn_count: 4, pilot: null, active: false, preview: '' };

/** 佩丽卡 (`voice_a`), not on the desktop: her topics and their turns. */
const OTHER = 'voice_a';
export const HANDOVER = 'da1e2f3a4b5c6d7e8f9a0b1c2d3e4f51';
const SHIFT = 'da2e3f4a5b6c7d8e9f0a1b2c3d4e5f62';
const OLD_PROTOCOL = 'da3e4f5a6b7c8d9e0f1a2b3c4d5e6f73';

const hers = (n: number, user_text: string, reply: string, started_at: number): WireTurn => ({
  ...wireTurn(n, `turn-va-${n}`, user_text ? 'text' : 'proactive', user_text, reply, started_at, started_at + 4),
  character_id: OTHER,
});

export const OTHER_TURNS: Record<string, WireTurn[]> = {
  [HANDOVER]: [hers(701, '', '交接清单我放在共享目录了，你有空过一眼。', atS(9, 40) - 10 * DAY / 1000), hers(702, '收到，晚点看。', '不急。看完告诉我一声就行。', atS(9, 46) - 10 * DAY / 1000)],
  [SHIFT]: [hers(711, '', '早。今天九点有站会，别忘了。', atS(7, 10) - 12 * DAY / 1000)],
  [OLD_PROTOCOL]: [hers(721, '', '旧版那个问题已经不影响了。', atS(16, 40) - 29 * DAY / 1000)],
};

const herConv = (id: string, title: string, days: number, o: Partial<WireConversation> = {}): WireConversation => {
  const t = OTHER_TURNS[id] ?? [];
  return { id, character_id: OTHER, title, pinned: false, archived: false, revision: 1, created_at: (t[0]?.started_at ?? atS(9, 0)) - 60, updated_at: t.at(-1)?.ended_at ?? atS(9, 0) - days * DAY / 1000, turn_count: t.length, pilot: null, active: false, preview: '', ...o };
};

export const OTHER_CONVS: WireConversation[] = [
  herConv(HANDOVER, '协议核心的交接', 10, { active: true }),
  herConv(SHIFT, '早班的提醒', 12),
  herConv(OLD_PROTOCOL, '旧版协议的问题', 29, { archived: true }),
];

/** `demo=files`: her topics whose reply left files, one with seven and one with one. */
const FILES_7 = 'cf7a2b3c4d5e6f7a8b9c0d1e2f3a4b5c';
const FILES_1 = 'cf1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c';

const wrote = (run_id: string, ...names: string[]): WireTurn['files'] => names.map((path) => ({ run_id, path, absolute_path: `/Users/me/Library/Agentic Complex/${run_id}/${path}`, version: 1 }));

export const FILES_TURNS: Record<string, WireTurn[]> = {
  [FILES_7]: [{
    ...wireTurn(802, 'turn-files-7', 'text', '把季度汇报要用的材料一起准备好，预算也要。', '都备齐了。周报和预算表是新做的，会议纪要我从录音里整理出来，图表单独存了一份。', atS(14, 12), atS(14, 28)),
    files: wrote('turn-files-7', '周报.md', '预算表.csv', '2026 年第四季度华东区域渠道合作伙伴联合推广方案与执行进度汇总说明（内部讨论修订稿）.md', '图表.svg', '会议纪要.md', '提交统计.json', '参考资料.pdf'),
  }],
  [FILES_1]: [{
    ...wireTurn(801, 'turn-files-1', 'text', '帮我把这周的提交整理成一份周报。', '写好了，按项目分了四组，最后一段是下周要接着做的事。', atS(14, 0), atS(14, 6)),
    files: wrote('turn-files-1', '周报.md'),
  }],
};

const filesConv = (id: string, title: string, active: boolean): WireConversation => {
  const t = FILES_TURNS[id]![0]!;
  return { id, character_id: CHARACTER, title, pinned: false, archived: false, revision: 1, created_at: t.started_at, updated_at: t.ended_at!, turn_count: 1, pilot: null, active, preview: t.reply };
};

export const FILES_CONVS = [filesConv(FILES_7, '季度汇报材料', true), filesConv(FILES_1, '本周周报', false)];
