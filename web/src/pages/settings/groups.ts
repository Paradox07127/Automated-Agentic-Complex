import type { GroupId } from './registry';

/** Settings groups in tab order, by what the user comes for; `desc` says in one line what the tab holds. */
export const SETTING_GROUPS: Array<{ id: GroupId; label: string; desc: string }> = [
  { id: 'general', label: '通用', desc: '调整界面外观、回复语言、桌面显示、开机启动与通知送达' },
  { id: 'behavior', label: '行为', desc: '调整桌面角色的活动方式、窗口互动、触碰反应与头顶浮层（所有角色共用）' },
  { id: 'render', label: '画面', desc: '调整桌面角色的画质、帧率、光照、阴影、镜头与天气（所有角色共用）' },
  { id: 'speak', label: '交流', desc: '配置语音与主动交互策略' },
  { id: 'perm', label: '能力', desc: '配置角色可执行的系统能力与所需系统权限' },
  { id: 'privacy', label: '感知', desc: '管理屏幕读取范围与数据外发策略' },
  { id: 'kernel', label: '内核', desc: '配置对话与任务使用的执行内核、账号及模型（所有角色共用）' },
  { id: 'services', label: '服务', desc: '配置语音合成、动作与模型接口的连接及运行状态' },
  { id: 'keys', label: '快捷键', desc: '配置系统全局快捷键' },
  { id: 'data', label: '数据', desc: '管理数据保留周期、存储位置与本地数据清理' },
  { id: 'about', label: '关于', desc: '查看版本信息与排障工具' },
];

/** 「设置 › <分组>」 for a group id, the path hints name. */
export function settingPath(id: string): string {
  const label = SETTING_GROUPS.find((g) => g.id === id)?.label;
  return label ? `设置 › ${label}` : '设置';
}
