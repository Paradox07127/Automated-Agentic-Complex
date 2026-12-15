import type { Demo } from '../../shell/types';

export const demos: Demo[] = [
  { name: 'default', params: {} }, // 欢迎：界面语言
  { name: 'char', params: { demo: 'char' } }, // 角色：名册、在桌面上、画质
  { name: 'char-empty', params: { demo: 'char-empty' } }, // 名册空：先不导入
  { name: 'chat', params: { demo: 'chat' } }, // 对话：Pi，还没有连接
  { name: 'chat-ok', params: { demo: 'chat-ok' } }, // 已连上
  { name: 'chat-off', params: { demo: 'chat-off' } }, // 和她对话关着
  { name: 'chat-key', params: { demo: 'chat-key' } }, // API Key 的服务
  { name: 'chat-local', params: { demo: 'chat-local', plugins: 'light_ai,voice,harness_bridge' } }, // 本机的 Codex：模型和思考强度
  { name: 'chat-login', params: { demo: 'chat-login', plugins: 'light_ai,voice,harness_bridge' } }, // 本机的 Codex 还没有登录
  { name: 'agentd-off', params: { demo: 'agentd-off' } }, // 后台没有运行
  { name: 'voice', params: { demo: 'voice' } }, // 声音：语音底模没下载，麦克风没允许、输入监控没问过
  { name: 'voice-loading', params: { demo: 'voice-loading' } }, // 正在下载语音底模
  { name: 'voice-nochar', params: { demo: 'voice-nochar' } }, // 还没有角色
  { name: 'voice-novoice', params: { demo: 'voice-novoice' } }, // 她没有声线
  { name: 'voice-granted', params: { demo: 'voice-granted' } }, // 语音底模和两项权限都好了
  { name: 'done', params: { demo: 'done' } }, // 完成
  { name: 'done-todo', params: { demo: 'done-todo' } }, // 还有没完成的项
  { name: 'light', params: { theme: 'light' } },
  { name: 'chat-light', params: { demo: 'chat', theme: 'light' } },
  { name: 'voice-light', params: { demo: 'voice', theme: 'light' } },
  { name: 'done-light', params: { demo: 'done', theme: 'light' } },
  { name: 'loading', params: { state: 'loading' } },
  { name: 'error', params: { state: 'error' } },
];
