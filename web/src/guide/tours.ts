// The page tours. A step points at the element carrying `data-guide="<target>"`; `{key:<setting id>}` in its text shows the
// user's current key for that setting. tests/e2e/guide.spec.ts opens every step of every tour, so a renamed or removed anchor fails it.
import type { PageId } from '../shell/nav';

/** `tip`: a card beside the target, its arrow toward it; `her`: the character's own box at the window's lower left. */
export type GuideSpeaker = 'tip' | 'her';

export interface GuideStep {
  /** `data-guide` of the element to frame; none shows only the character's box. */
  target?: string;
  text: string;
  speaker: GuideSpeaker;
  /** The frame round the target; square unless given. */
  shape?: 'square' | 'circle';
  /** A hand over the target that shows how to use it. */
  gesture?: 'click' | 'drag';
}

/**
 * `weak`: opens by itself on the page's first visit, dims without taking clicks, at most 3 steps; a step whose target is not on
 * screen is passed over. `strong`: lets only the framed target take clicks, at most 4 steps, `title` names the feature at its start.
 */
export interface GuideTour {
  id: string;
  page: PageId;
  kind: 'weak' | 'strong';
  title?: string;
  steps: readonly GuideStep[];
}

export const TOURS: readonly GuideTour[] = [
  {
    id: 'home',
    page: 'home',
    kind: 'weak',
    steps: [
      { target: 'home-pages', speaker: 'her', text: '欢迎回来！左边的大键直接进入各个页面。' },
      { target: 'home-tools', speaker: 'tip', text: '右边是常用操作和各页的分区，点一下就到。灰色的功能还没开启，点它会带你去开启。' },
      { target: 'home-help', speaker: 'tip', shape: 'circle', text: '右上角的「?」打开帮助，页面说明、手册和排障都在里面。' },
    ],
  },
  {
    id: 'chat',
    page: 'chat',
    kind: 'weak',
    steps: [
      { target: 'chat-composer', speaker: 'her', text: '在这里打字，按回车发给我。按住 {key:hk_ptt} 也可以直接对我说话。' },
      { target: 'chat-topics', speaker: 'tip', text: '左边是话题列表，每个角色的话题分开保存。' },
      { target: 'chat-model', speaker: 'tip', text: '现在还没有能用的模型。点「前往配置」，到「设置 › 内核」登录账号后就能聊天。' },
    ],
  },
  {
    id: 'character',
    page: 'character',
    kind: 'weak',
    steps: [
      { target: 'char-sections', speaker: 'her', text: '我的外观、动作和声线都在这一页，用右边这一栏切换；最下面一格是 MMD 舞蹈。' },
      { target: 'char-manage', speaker: 'tip', shape: 'circle', gesture: 'click', text: '新的角色包在「角色管理」里导入，已有的角色也在那里导出或卸载。' },
      { speaker: 'her', text: '想看我做什么动作，就到「动作」里挑一个试试。' },
    ],
  },
  {
    id: 'settings',
    page: 'settings',
    kind: 'weak',
    steps: [
      { target: 'page-tabs', speaker: 'her', text: '设置按想做的事分成几组，用上面的页签切换。' },
      { target: 'set-perm', speaker: 'tip', gesture: 'click', text: '「能力」里每项功能一条开关，写着它能做什么；ⓘ 里是需要的权限和花费。' },
      { target: 'set-search', speaker: 'tip', text: '记不清在哪一组，就在这里搜，任何设置都能找到。' },
    ],
  },
  {
    id: 'memory',
    page: 'memory',
    kind: 'weak',
    steps: [
      { target: 'memory-facts', speaker: 'her', text: '这里是我记下的你的事。哪条不对，点开就能改，也可以删掉。' },
      { target: 'memory-review', speaker: 'tip', text: '「回顾」按时间整理你在电脑上做过的事，屏幕感知开着时才会记录。' },
    ],
  },
];

/** The tour that opens by itself on `page`, if it has one. */
export const pageTour = (page: string | undefined): GuideTour | undefined => TOURS.find((t) => t.page === page && t.kind === 'weak');
