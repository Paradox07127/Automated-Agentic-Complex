import type { CSSProperties } from 'react';
import { Icon, type IconName } from '../Icon';
import type { CanvasNodeSpec, CanvasProps, CanvasWire } from './Canvas';
import type { CanvasGroupProps } from './CanvasGroup';
import type { CanvasNodeState, CanvasPoint, CanvasPort } from './geometry';

// Feature canvas: the board's 15 features, 6 groups and 2 any-one joins (notes/tools/ui-board/iter-1218/features_canvas.py).
const A = 34;
const B = 350;
const C = 664;
const F: Array<[string, string, IconName, number, number, CanvasNodeState, string]> = [
  ['ai', 'AI 对话', 'g-chat', A, 110, 'lit', '和你对话，记住你说过的事'],
  ['voice', '语音', 'voice', A, 186, 'lit', '角色用语音说，你也能对角色说'],
  ['krn', '外部内核接入', 'kernel', A, 300, 'off', '用本机已装的智能体当内核'],
  ['code', '智能体会话', 'file', A, 376, 'off', '跟进你交给编程智能体的任务'],
  ['ext', '外部智能体接入', 'hub', B, 300, 'off', '本机其他智能体能和角色对话'],
  ['task', '派发任务与定时任务', 'g-task', B, 110, 'lit', '后台办较长的事，可定时'],
  ['cu', '电脑操作', 'hand', B, 186, 'off', '在你授权的窗口里替你点击和输入'],
  ['read', '屏幕识读', 'search', A, 490, 'lit', '按快捷键时读一次屏幕'],
  ['live', '实时桌面协作', 'eye', A, 566, 'off', '请角色讲解、引导或操作'],
  ['aw', '屏幕感知', 'look', A, 642, 'off', '了解你在用哪个窗口、在做什么'],
  ['brief', '每日简报', 'history', B, 642, 'lock', '记下这一天角色做了什么'],
  ['gen', '动作生成', 'star', C, 110, 'off', '用一句话为角色生成新动作'],
  ['cap', '视频动捕', 'play', C, 186, 'off', '把视频里的动作套到角色身上'],
  ['card', '和角色打牌', 'grid', C, 262, 'off', '和角色打一局 21 点'],
  ['u1', '截图翻译', 'g-shot', C, 490, 'off', '把截图里的字翻成中文'],
];
const WORD: Record<CanvasNodeState, string> = { lit: '开', off: '关', lock: '缺前提' };

const box: CSSProperties = { flex: 'none', display: 'grid', placeItems: 'center', width: 38, height: 38, background: 'var(--ef-row)', boxShadow: 'inset 0 0 0 1px var(--ef-slab-rim)' };
const litBox: CSSProperties = { ...box, background: 'var(--ef-accent)', color: 'var(--ef-on-accent)' };
const tag = (state: CanvasNodeState): CSSProperties => ({
  position: 'absolute',
  right: 6,
  top: -9,
  height: 18,
  padding: '0 6px',
  borderRadius: 9,
  font: 'var(--ef-t-meta)',
  background: state === 'lit' ? 'var(--ef-accent)' : state === 'lock' ? 'var(--ef-g-reddot)' : 'var(--ef-surface-3)',
  color: state === 'lit' ? 'var(--ef-on-accent)' : 'var(--ef-text-1)',
});

function Feature({ name, icon, state, what }: { name: string; icon: IconName; state: CanvasNodeState; what: string }) {
  return (
    <>
      <span style={state === 'lit' ? litBox : box}>
        <Icon name={icon} size={20} />
      </span>
      <span style={{ display: 'grid', gap: 2, minWidth: 0 }}>
        <b style={{ font: 'var(--ef-t-h3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{name}</b>
        <small style={{ font: 'var(--ef-fw-regular) var(--ef-fs-caption) / 15px var(--ef-font-sans)', color: 'var(--ef-text-2)', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
          {what}
        </small>
      </span>
      <span style={tag(state)}>{WORD[state]}</span>
    </>
  );
}

const PLUGINS = new Set(['u1']);
const featureNodes: CanvasNodeSpec[] = [
  ...F.map(([id, name, icon, x, y, state, what]): CanvasNodeSpec => ({
    id,
    x,
    y,
    w: 186,
    h: 62,
    state,
    badge: PLUGINS.has(id) ? '插件' : undefined,
    label: `${name}，${WORD[state]}`,
    children: <Feature name={name} icon={icon} state={state} what={what} />,
  })),
  {
    id: 'add',
    x: C,
    y: 566,
    w: 186,
    h: 62,
    shape: 'add',
    label: '导入插件…',
    onPress: () => undefined,
    children: (
      <>
        <span style={{ ...box, background: 'none', boxShadow: 'none' }}>
          <Icon name="plus" size={20} />
        </span>
        <span style={{ display: 'grid', gap: 2, minWidth: 0 }}>
          <b style={{ font: 'var(--ef-t-h3)', color: 'var(--ef-text-1)' }}>导入插件…</b>
          <small style={{ font: 'var(--ef-fw-regular) var(--ef-fs-caption) / 15px var(--ef-font-sans)' }}>选文件夹，或把它拖到画布上</small>
        </span>
      </>
    ),
  },
];
const stateOf = new Map(F.map((f) => [f[0], f[5]]));
const featureGroups: Array<[string, string, CanvasGroupProps['tone'], string[], boolean?]> = [
  ['g1', '对话与语音', 'accent', ['ai', 'voice']],
  ['g2', '任务与操作', 'blue', ['task', 'cu']],
  ['g4', '创作与娱乐', 'orange', ['gen', 'cap', 'card']],
  ['g6', '外部接入', 'violet', ['krn', 'code', 'ext']],
  ['g3', '屏幕感知', 'green', ['read', 'live', 'aw', 'brief']],
  ['g5', '自定义插件', undefined, ['u1', 'add'], true],
];
const homeOf = (nodes: CanvasNodeSpec[]) => () => Object.fromEntries(nodes.map((n) => [n.id, { x: n.x, y: n.y }]));

const features: CanvasProps = {
  label: '功能',
  nodes: featureNodes,
  groups: featureGroups.map(([id, title, tone, members, dashed]) => ({
    id,
    title,
    tone,
    members,
    dashed,
    count: `${members.filter((m) => stateOf.get(m) === 'lit').length}/${members.filter((m) => stateOf.has(m)).length}`,
  })),
  joins: [
    { id: 'j1', ins: ['ai', 'krn'], outs: ['task', 'ext'], dx: -76, label: '任一' },
    { id: 'j2', ins: ['j1', 'live'], outs: ['cu'], dx: -34, label: '任一' },
  ],
  wires: [
    { from: 'aw', to: 'brief', state: 'off', label: '屏幕感知 › 每日简报' },
    { from: 'read', to: 'u1', state: 'lit', label: '屏幕识读 › 截图翻译' },
  ],
  selected: 'cu',
  focusWires: true,
  arrange: homeOf(featureNodes),
  ground: 'hatch',
  legend: [
    { mark: 'lit', label: '前提已开' },
    { mark: 'off', label: '前提没开' },
    { mark: 'join', label: '任一项开着就行' },
  ],
};

// Motion editor: triggers, clips with a signal port and pose ports, return chips, and one missing transition.
// Pose ports sit level at y 44 on every clip; the signal port near the top.
const sig: CanvasPort = { id: 's', label: '触发', tone: 'white', y: 11 };
const pose = (id: string, tone: 'blue' | 'green', y = 44): CanvasPort => ({ id, tone, label: tone === 'blue' ? '站' : '坐', y });
const clipPorts = (i: 'blue' | 'green', o: 'blue' | 'green', signal = true) => ({ in: [...(signal ? [sig] : []), pose('i', i)], out: [pose('o', o)] });

const head = (base: boolean): CSSProperties => ({
  position: 'absolute',
  left: 0,
  right: 0,
  top: 0,
  height: 22,
  padding: '0 8px 0 10px',
  font: 'var(--ef-fw-medium) var(--ef-fs-caption) / 22px var(--ef-font-sans)',
  background: base ? 'var(--ef-rule)' : 'var(--ef-surface-3)',
  boxShadow: `inset 3px 0 0 ${base ? 'var(--ef-text-1)' : 'var(--ef-g-state-closed)'}`,
});
const role: CSSProperties = { padding: '0 4px', marginRight: 5, background: 'var(--ef-slab)', font: 'var(--ef-fw-semibold) var(--ef-fs-caption) / 16px var(--ef-font-sans)' };

function Clip({ name, part, len, base = false }: { name: string; part: string; len: string; base?: boolean }) {
  return (
    <>
      <span style={head(base)}>{name}</span>
      <span style={{ position: 'absolute', left: 10, top: 28, font: 'var(--ef-t-meta)', color: 'var(--ef-text-2)', whiteSpace: 'nowrap' }}>
        <span style={role}>{part}</span>
        {len}
      </span>
    </>
  );
}

function Trigger({ name, when }: { name: string; when: string }) {
  return (
    <span style={{ display: 'grid', paddingLeft: 6, font: 'var(--ef-t-meta)', whiteSpace: 'nowrap' }}>
      <b style={{ fontWeight: 500 }}>{name}</b>
      <small style={{ font: 'inherit', color: 'var(--ef-text-2)' }}>{when}</small>
    </span>
  );
}

const ret = (id: string, x: number, y: number): CanvasNodeSpec => ({
  id,
  x,
  y,
  w: 112,
  h: 22,
  ports: { in: [pose('i', 'blue', 11)], out: [] },
  label: '回到放松站姿',
  children: <span style={{ font: 'var(--ef-t-meta)', paddingLeft: 4 }}>回到放松站姿</span>,
});
const clip = (id: string, x: number, y: number, name: string, part: string, len: string, ports = clipPorts('blue', 'blue'), state: CanvasNodeState = 'off'): CanvasNodeSpec => ({
  id,
  x,
  y,
  w: 108,
  h: 66,
  ports,
  state,
  label: `${name}，${part}，${len}`,
  children: <Clip name={name} part={part} len={len} />,
});
const trig = (id: string, x: number, y: number, name: string, when: string): CanvasNodeSpec => ({
  id,
  x,
  y,
  w: 124,
  h: 50,
  shape: 'trigger',
  ports: { in: [], out: [{ id: 'o', label: '触发', y: 25 }] },
  label: `触发：${name}`,
  children: <Trigger name={name} when={when} />,
});

const motionNodes: CanvasNodeSpec[] = [
  trig('t1', 12, 30, '空闲第 1 档', '20–40 秒后'),
  { ...clip('b1', 12, 116, '放松站姿', '常驻', '一圈 2.4 秒', clipPorts('blue', 'blue', false)), h: 80, children: <Clip name="放松站姿" part="常驻" len="一圈 2.4 秒" base /> },
  trig('t2', 12, 250, '坐窗', '窗口停住 30 秒'),
  clip('n1', 152, 36, '伸懒腰', '起', '1.2 秒', clipPorts('blue', 'blue'), 'lit'),
  clip('n2', 312, 36, '伸懒腰', '循环', '一圈 1.6 秒', clipPorts('blue', 'blue', false), 'lit'),
  clip('n3', 472, 36, '伸懒腰', '收', '1.4 秒', clipPorts('blue', 'blue', false), 'lit'),
  ret('r1', 632, 59),
  clip('n4', 152, 150, '转个圈', '单次', '2.6 秒'),
  ret('r2', 432, 173),
  clip('n5', 152, 254, '坐下', '过渡', '1.6 秒', clipPorts('blue', 'green')),
  { ...clip('b2', 292, 252, '坐姿', '常驻', '一圈 3.0 秒', clipPorts('green', 'green', false)), h: 80, children: <Clip name="坐姿" part="常驻" len="一圈 3.0 秒" base /> },
  {
    id: 's1',
    x: 432,
    y: 254,
    w: 108,
    h: 66,
    shape: 'gap',
    ports: { in: [pose('i', 'green')], out: [pose('o', 'blue')] },
    label: '缺过渡，坐 › 站',
    children: (
      <span style={{ display: 'grid', justifyItems: 'center', font: 'var(--ef-t-meta)', color: 'var(--ef-text-2)', whiteSpace: 'nowrap' }}>
        <b style={{ display: 'flex', alignItems: 'center', gap: 4, color: 'var(--ef-danger-vivid)', fontWeight: 500 }}>
          <Icon name="warn" size={12} />
          缺过渡
        </b>
        拖一段起身过来
        <span>坐 › 站</span>
      </span>
    ),
  },
  clip('n6', 572, 254, '比心', '单次', '3.2 秒'),
  ret('r3', 712, 276),
  trig('t3', 432, 374, '坐着空闲时', '40–90 秒后'),
];

const motionWires: CanvasWire[] = [
  { from: 't1:o', to: 'n1:s' },
  { from: 't1:o', to: 'n4:s' },
  { from: 't2:o', to: 'n5:s' },
  { from: 't3:o', to: 'n6:s' },
  { from: 'b1:o', to: 'n4:i' },
  { from: 'b1:o', to: 'n5:i' },
  { from: 'n5:o', to: 'b2:i' },
  { from: 'n6:o', to: 'r3:i' },
  { from: 'n4:o', to: 'r2:i', slot: '46 cm │ 会硬切' },
  { from: 'b2:o', to: 's1:i', state: 'missing' },
  { from: 's1:o', to: 'n6:i', state: 'missing' },
  { from: 'b1:o', to: 'n1:i', state: 'lit', slot: '4 cm' },
  { from: 'n1:o', to: 'n2:i', state: 'lit', slot: '3 cm' },
  { from: 'n2:o', to: 'n3:i', state: 'lit', slot: '5 cm' },
  { from: 'n3:o', to: 'r1:i', state: 'lit', slot: '6 cm' },
];

const motion: CanvasProps = {
  label: '动作编排',
  nodes: motionNodes,
  wires: motionWires,
  groups: [
    { id: 'c1', title: '伸懒腰', count: '3 段', members: ['n1', 'n2', 'n3'], dashed: true },
    { id: 'c2', title: '坐到窗边', count: '2 段', members: ['n5', 'b2'], dashed: true },
  ],
  selected: 'n2',
  focusWires: true,
  arrange: homeOf(motionNodes),
  onConnect: () => undefined,
  ground: 'dots',
  legend: [
    { mark: 'blue', label: '站' },
    { mark: 'green', label: '坐' },
    { mark: 'violet', label: '坐地上' },
    { mark: 'lit', label: '接得上' },
    { mark: 'missing', label: '缺过渡' },
  ],
};

// Fifty nodes and eighty wires: the drag budget case.
const COLS = 10;
const STATES: CanvasNodeState[] = ['lit', 'off', 'off', 'lock'];
const fiftyNodes: CanvasNodeSpec[] = Array.from({ length: 50 }, (_, i) => {
  const state = STATES[i % STATES.length]!;
  const p: CanvasPoint = { x: (i % COLS) * 220, y: Math.floor(i / COLS) * 130 + 40 };
  return { id: `n${i}`, ...p, w: 160, h: 56, state, label: `节点 ${i + 1}`, children: <Feature name={`节点 ${i + 1}`} icon="grid" state={state} what="第二行说明" /> };
});
const fiftyWires: CanvasWire[] = [
  ...fiftyNodes.flatMap((n, i) => (i % COLS < COLS - 1 ? [{ from: n.id, to: `n${i + 1}` }] : [])),
  ...fiftyNodes.flatMap((n, i) => (i % COLS < COLS - 1 && i < 40 ? [{ from: n.id, to: `n${i + 11}` }] : [])),
]
  .slice(0, 80)
  .map((w) => ({ ...w, state: stateOf50(w.from), label: `${w.from} › ${w.to}` }));
function stateOf50(id: string) {
  return fiftyNodes.find((n) => n.id === id)?.state === 'lit' ? ('lit' as const) : ('off' as const);
}

const fifty: CanvasProps = {
  label: '五十个节点',
  nodes: fiftyNodes,
  wires: fiftyWires,
  groups: Array.from({ length: 5 }, (_, r) => ({ id: `row${r}`, title: `第 ${r + 1} 行`, members: fiftyNodes.slice(r * COLS, r * COLS + COLS).map((n) => n.id) })),
  arrange: homeOf(fiftyNodes),
};

// Motion wires coloured by pose: stand blue, sit green; a return that jumps 46 cm is hard.
const POSE: Record<string, 'blue' | 'green'> = { 'n5:o': 'green', 'b2:o': 'green' };
const posedWires: CanvasWire[] = motionWires.map((w) => {
  if (w.from === 'n4:o') return { ...w, state: 'hard', slot: '46 cm │ 会硬切', label: '转个圈 › 回到放松站姿，会硬切' };
  if (w.from.endsWith(':o') && w.from[0] !== 't' && w.state !== 'missing') return { ...w, state: 'lit', tone: POSE[w.from] ?? 'blue' };
  return w;
});
const posed: CanvasProps = {
  ...motion,
  wires: posedWires,
  selected: null,
  focusWires: false,
  legend: [
    { mark: 'blue', label: '站' },
    { mark: 'green', label: '坐' },
    { mark: 'violet', label: '坐地上' },
    { mark: 'lit', tone: 'blue', label: '接得上' },
    { mark: 'hard', label: '会硬切' },
    { mark: 'missing', label: '缺过渡' },
  ],
};

export const CanvasDemos: Array<{ name: string; props: CanvasProps }> = [
  { name: 'features', props: features },
  { name: 'motion', props: motion },
  { name: 'fifty', props: fifty },
  { name: 'posed', props: posed },
  { name: 'posed-picked', props: { ...posed, selectedWire: 'n4:o>r2:i' } },
  { name: 'wire-picked', props: { ...features, selected: null, selectedWire: 'read>u1' } },
  { name: 'unfocused', props: { ...features, focusWires: false } },
  { name: 'drop', props: { ...features, selected: null, onDropItem: () => undefined } },
];
