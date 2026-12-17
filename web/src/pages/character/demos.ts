import type { Demo } from '../../shell/types';

export const demos: Demo[] = [
  { name: 'default', params: {} },
  { name: 'ok', params: { demo: 'ok' } }, // 原型「正常」：两项开关未保存
  { name: 'light', params: { theme: 'light' } }, // 亮色主题
  { name: 'scene', params: { scene: 'inn' } }, // 客栈场景：舞台画迎客站位
  { name: 'manage', params: { pane: 'manage' } }, // 角色管理：全部角色一行一个，导出、卸载、多选
  { name: 'mmd', params: { pane: 'mmd' } }, // MMD 舞蹈库
  { name: 'mmd-mocap', params: { pane: 'mmd', view: 'mocap' } }, // MMD 视频动捕
  { name: 'loading', params: { state: 'loading' } }, // 加载
  { name: 'error', params: { state: 'error' } }, // 读取失败
  { name: 'playing', params: { demo: 'playing' } }, // 桌面预览播放中
  { name: 'disconnected', params: { demo: 'disconnected' } }, // 后台断开：标出上次读到状态的时间
  { name: 'offline', params: { demo: 'offline' } }, // 角色未运行：只读，[重启角色]
  { name: 'switching', params: { demo: 'switching' } }, // 切换进行中
  { name: 'switchfail', params: { demo: 'switchfail' } }, // 切换被拒绝，停在那一格写原因
  { name: 'switch-confirm', params: { demo: 'switch-confirm' } }, // 切换前确认
  { name: 'state-none', params: { demo: 'state-none' } }, // 状态还没开始记录
  { name: 'voice-builtin', params: { pane: 'voice', tab: 'cfg', demo: 'voice-builtin' } }, // 声线：GPT-SoVITS 接口应用内置，角色包自带模型
  { name: 'voice-builtin-light', params: { pane: 'voice', tab: 'cfg', demo: 'voice-builtin', theme: 'light' } },
  { name: 'voice-builtin-base', params: { pane: 'voice', tab: 'cfg', demo: 'voice-builtin-base' } }, // 声线：应用内置，底模下载中
  { name: 'voice-api', params: { pane: 'voice', tab: 'cfg', demo: 'voice-api' } }, // 声线：GPT-SoVITS 接口，权重与参考音频已填
  { name: 'voice-api-light', params: { pane: 'voice', tab: 'cfg', demo: 'voice-api', theme: 'light' } },
  { name: 'voice-api-empty', params: { pane: 'voice', tab: 'cfg', demo: 'voice-api-empty' } }, // 声线：GPT-SoVITS 接口什么都没填，不支持
  { name: 'voice-openai', params: { pane: 'voice', tab: 'cfg', demo: 'voice-openai' } }, // 声线：OpenAI 兼容接口，模型与音色
  { name: 'voice-openai-light', params: { pane: 'voice', tab: 'cfg', demo: 'voice-openai', theme: 'light' } },
  { name: 'voice-sync', params: { pane: 'voice', tab: 'cfg', demo: 'voice-sync' } }, // 声线：口型同步接口，声线包与档位
  { name: 'voice-sync-light', params: { pane: 'voice', tab: 'cfg', demo: 'voice-sync', theme: 'light' } },
];
