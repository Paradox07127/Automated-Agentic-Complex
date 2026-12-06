// GET /characters/:character_id/profile (character/profile_routes.py): `si` and `voice_a` have game data; `cedar`'s package has none.
import { CHARACTERS } from './fixtures';
import type { MockRoute } from './types';

const PROFILES: Record<string, { fields: Array<{ key: string; label: string; value: string | null }>; records: string[] }> = {
  si: {
    fields: [
      { key: 'en_name', label: '英文名', value: 'SI' },
      { key: 'code_name', label: '代号', value: '示例乙' },
      { key: 'gender', label: '性别', value: '女' },
      { key: 'identity', label: '身份认证', value: '示例工业公司 · 外勤人员' },
      { key: 'birthday', label: '生日', value: '■■' },
      { key: 'race', label: '种族', value: '示例族' },
    ],
    records: [
      '示例乙于第三期招募时加入外勤小组，负责边境据点之间的物资往来与线路巡检。入职评估记录显示，其对复杂地形的判断准确，能在通讯中断时独立完成任务。',
      '示例乙习惯在每次出发前整理一份手写清单，清单的格式多年未变。据同组成员描述，这份清单曾在一次断电事故中帮助小组按原路线安全返回。',
      '档案中关于其早年经历的部分条目尚未解密，相关查询请向人事部门提交申请。',
    ],
  },
  voice_a: {
    fields: [
      { key: 'code_name', label: '代号', value: '甲' },
      { key: 'gender', label: '性别', value: '男' },
      { key: 'identity', label: '身份认证', value: '示例研究所' },
      { key: 'birthday', label: '生日', value: '11月4日' },
      { key: 'race', label: '种族', value: null },
    ],
    records: ['示例甲负责研究所的样本归档工作。'],
  },
};

export const routes: MockRoute[] = [
  {
    method: 'GET',
    path: '/characters/:character_id/profile',
    handler: ({ params }) => {
      const id = params.character_id ?? '';
      if (!CHARACTERS.some((c) => c.id === id)) return { status: 404, body: { error: 'unknown_character' } };
      return { status: 200, body: PROFILES[id] ?? { fields: [], records: [] } };
    },
  },
];
