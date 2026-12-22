import type { Demo } from '../../shell/types';

// Every state below must open by URL and look right.
export const demos: Demo[] = [
  { name: 'default', params: { plugins: 'all', perms: 'granted:all' } }, // 每张功能卡都开着、可用
  { name: 'board', params: { plugins: 'light_ai,voice,personal_agent,screen_reading,-dance', perms: 'denied:accessibility', item: 'plugins.computer_use' } }, // 样机：4 项开着，选中电脑操作
  { name: 'board-list', params: { view: 'list', plugins: 'light_ai,screen_awareness,screen_reading,coding_sessions,daily_brief,personal_agent,-voice,-dance' } }, // 样机的列表：语音、电脑操作关着
  { name: 'light', params: { plugins: 'all', perms: 'granted:all', theme: 'light' } }, // 亮色主题
  { name: 'prereq', params: { plugins: '-light_ai,personal_agent', item: 'plugins.personal_agent' } }, // 派发任务缺前置：AI 对话未开启，点它落到那张卡
  { name: 'perm', params: { plugins: 'all', perms: 'denied:screenRecording,accessibility', item: 'plugins.screen_awareness' } }, // 缺权限：去授权
  { name: 'service', params: { plugins: 'all', perms: 'granted:all', feature: 'service', item: 'plugins.motion_generation' } }, // 服务未连接
  { name: 'details', params: { plugins: 'all', perms: 'granted:all', item: 'tts' } }, // 链接落到语音卡的细项：展开占满一行
  { name: 'voice-builtin', params: { demo: 'voice-builtin', item: 'svc_tts' } }, // 语音合成卡片：GPT-SoVITS 接口，应用内置就绪
  { name: 'voice-builtin-light', params: { demo: 'voice-builtin', item: 'svc_tts', theme: 'light' } },
  { name: 'voice-builtin-base', params: { demo: 'voice-builtin-base', item: 'svc_tts' } }, // 应用内置：底模下载 42%
  { name: 'voice-builtin-nomodel', params: { demo: 'voice-builtin-nomodel', item: 'svc_tts' } }, // 应用内置：当前角色没带声音模型
  { name: 'voice-api', params: { demo: 'voice-api', item: 'svc_tts' } }, // GPT-SoVITS 接口，地址 http://127.0.0.1:9880 已连接
  { name: 'voice-api-light', params: { demo: 'voice-api', item: 'svc_tts', theme: 'light' } },
  { name: 'voice-openai', params: { demo: 'voice-openai', item: 'svc_tts' } }, // OpenAI 兼容接口，地址 http://127.0.0.1:8880 已连接
  { name: 'voice-openai-light', params: { demo: 'voice-openai', item: 'svc_tts', theme: 'light' } },
  { name: 'voice-sync', params: { demo: 'voice-sync', item: 'svc_tts' } }, // 口型同步接口已连接
  { name: 'voice-sync-light', params: { demo: 'voice-sync', item: 'svc_tts', theme: 'light' } },
  { name: 'voice-breeze-api', params: { demo: 'voice-breeze-api', item: 'svc_tts' } }, // Breeze 服务，地址 http://127.0.0.1:8090 已连接
  { name: 'voice-breeze-api-light', params: { demo: 'voice-breeze-api', item: 'svc_tts', theme: 'light' } },
  { name: 'off', params: {} }, // 默认功能：关着的卡只显示可设置项
  { name: 'confirm-danger', params: { plugins: 'all', demo: 'confirm-danger', item: 'wintext' } }, // 关闭并删除 214 条
  { name: 'hooks-off', params: { plugins: 'all', demo: 'hooks-off', item: 'hooks' } }, // 审批 hook 未安装：安装步骤
  { name: 'hooks-off-light', params: { plugins: 'all', demo: 'hooks-off', item: 'hooks', theme: 'light' } },
];
