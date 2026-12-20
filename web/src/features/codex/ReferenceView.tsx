import { PLUGINS, type PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import type { PluginState } from '../../shell/plugins';
import { SHOWCASE_ITEMS } from './data';
import styles from './CodexShell.module.css';

interface HotkeyRowSpec {
  id: string;
  zh: string;
  en: string;
  mac: string;
  win: string;
  plugin?: string;
}

const GLOBAL_KEYS: readonly HotkeyRowSpec[] = [
  { id: 'hk_ptt', zh: '按住语音输入', en: 'Hold to Talk', mac: '按住右侧 Option', win: '按住右侧 Ctrl', plugin: 'voice' },
  { id: 'hk_talk', zh: '点按开始/结束语音输入', en: 'Toggle Voice Input', mac: '未设置（可自定义）', win: '未设置（可自定义）', plugin: 'voice' },
  { id: 'hk_quick', zh: '打开快速输入', en: 'Quick Input', mac: '⌃⌥Space', win: 'Ctrl+Alt+Space' },
  { id: 'hk_look', zh: '触发屏幕识读', en: 'Read My Screen', mac: '⌃⌥L', win: 'Ctrl+Alt+L', plugin: 'screen_reading' },
  { id: 'hk_sel', zh: '读取选中文本 / 剪贴板', en: 'Read Selection / Clipboard', mac: '⌃⌥S', win: 'Ctrl+Alt+S', plugin: 'screen_reading' },
  { id: 'hk_wheel', zh: '打开快捷轮盘', en: 'Quick Wheel', mac: '⌃⌥R', win: 'Ctrl+Alt+R' },
  { id: 'hk_hide', zh: '显示或隐藏桌面角色', en: 'Show / Hide Character', mac: '⌃⌥H', win: 'Ctrl+Alt+H' },
  { id: 'hk_pass', zh: '切换全局鼠标穿透', en: 'Toggle Click-Through', mac: '⌃⌥P', win: 'Ctrl+Alt+P' },
];

const WINDOW_KEYS: readonly HotkeyRowSpec[] = [
  { id: 'hk_cmdk', zh: '全局搜索（页面 / 设置 / 文档）', en: 'Global Search', mac: '⌘K', win: 'Ctrl+K' },
  { id: 'hk_new', zh: '派发新任务', en: 'New Background Task', mac: '⌘N', win: 'Ctrl+N', plugin: 'personal_agent' },
  { id: 'hk_p0', zh: '主页（手表菜单）', en: 'Home', mac: '⌘0', win: 'Ctrl+0' },
  { id: 'hk_p1', zh: '每日简报', en: 'Daily Brief', mac: '⌘1', win: 'Ctrl+1', plugin: 'daily_brief' },
  { id: 'hk_p2', zh: '对话页', en: 'Chat', mac: '⌘2', win: 'Ctrl+2' },
  { id: 'hk_p3', zh: '记忆页', en: 'Memory', mac: '⌘3', win: 'Ctrl+3' },
  { id: 'hk_p4', zh: '角色与舞蹈', en: 'Character & Dance', mac: '⌘4', win: 'Ctrl+4' },
  { id: 'hk_p5', zh: '任务页', en: 'Tasks', mac: '⌘5', win: 'Ctrl+5', plugin: 'personal_agent' },
  { id: 'hk_p6', zh: '功能技能树', en: 'Features', mac: '⌘6', win: 'Ctrl+6' },
  { id: 'hk_set', zh: '设置', en: 'Settings', mac: '⌘,', win: 'Ctrl+,' },
  { id: 'hk_qe', zh: '切换当前页内部页签', en: 'Switch Page Tabs', mac: 'Q / E', win: 'Q / E' },
  { id: 'hk_esc', zh: '返回上一级 / 关闭弹窗', en: 'Back / Close Modal', mac: 'Esc', win: 'Esc' },
];

const PERM_LABEL: Record<string, { zh: string; en: string }> = {
  microphone: { zh: '麦克风', en: 'Microphone' },
  inputMonitoring: { zh: '输入监听（可选）', en: 'Input Monitoring (opt)' },
  accessibility: { zh: '辅助功能', en: 'Accessibility' },
  screenRecording: { zh: '屏幕录制', en: 'Screen Recording' },
  browserAutomation: { zh: '浏览器自动化', en: 'Browser Automation' },
  automation: { zh: '自动化（可选）', en: 'Automation (opt)' },
};

const COST_LABEL: Record<string, { zh: string; en: string }> = {
  none: { zh: '无花费', en: 'None' },
  local: { zh: '本机算力', en: 'Local compute' },
  model: { zh: '模型额度', en: 'Model usage' },
  model_high: { zh: '较高模型额度', en: 'Higher model usage' },
  service: { zh: '自建服务', en: 'Self-hosted server' },
  own_account: { zh: '外部工具自带账号', en: 'External tool account' },
};

export function HotkeyReference({
  os,
  en,
  formatKeys,
}: {
  os: 'mac' | 'win';
  en: boolean;
  formatKeys?: (text: string) => string;
}) {
  const showKey = (row: HotkeyRowSpec) => {
    if (formatKeys && row.id.startsWith('hk_') && !row.id.startsWith('hk_p') && row.id !== 'hk_set' && row.id !== 'hk_qe' && row.id !== 'hk_esc') {
      const resolved = formatKeys(`{key:${row.id}}`);
      if (resolved && !resolved.includes('{key:') && resolved !== '快捷键') return resolved;
    }
    return os === 'win' ? row.win : row.mac;
  };

  return (
    <div className={styles.fadeEnter}>
      <h3 className={styles.mdH2}>
        <span className={styles.mdHMark}>//</span>
        {en ? `Global Desktop Shortcuts (${os === 'win' ? 'Windows' : 'macOS'})` : `全局桌面快捷键（${os === 'win' ? 'Windows' : 'macOS'}）`}
      </h3>
      <p className={styles.mdP}>
        {en
          ? 'Customize or clear any global shortcut in Settings › Shortcuts.'
          : '所有全局快捷键均可在「设置 › 快捷键」中自定义或清除。'}
      </p>
      <div className={styles.mdTableWrap}>
        <table className={styles.mdTable}>
          <thead>
            <tr>
              <th>{en ? 'ACTION' : '操作'}</th>
              <th>{en ? 'KEY' : '按键'}</th>
              <th>{en ? 'REQUIRES' : '所属模块'}</th>
            </tr>
          </thead>
          <tbody>
            {GLOBAL_KEYS.map((row) => (
              <tr key={row.id}>
                <td>{en ? row.en : row.zh}</td>
                <td>
                  <code className={styles.inlineCode}>{showKey(row)}</code>
                </td>
                <td>{row.plugin ?? (en ? 'Core' : '基础内置')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h3 className={styles.mdH2}>
        <span className={styles.mdHMark}>//</span>
        {en ? 'Main Window Shortcuts' : '主控台窗口快捷键'}
      </h3>
      <div className={styles.mdTableWrap}>
        <table className={styles.mdTable}>
          <thead>
            <tr>
              <th>{en ? 'NAVIGATION' : '跳转 / 操作'}</th>
              <th>{en ? 'KEY' : '按键'}</th>
            </tr>
          </thead>
          <tbody>
            {WINDOW_KEYS.map((row) => (
              <tr key={row.id}>
                <td>{en ? row.en : row.zh}</td>
                <td>
                  <code className={styles.inlineCode}>{os === 'win' ? row.win : row.mac}</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function CapabilityMatrix({
  en,
  plugins,
  onOpenEntry,
}: {
  en: boolean;
  plugins?: Partial<PluginState>;
  onOpenEntry: (docId: string) => void;
}) {
  const byId = new Map(SHOWCASE_ITEMS.map((s) => [s.id, s]));
  return (
    <div className={styles.fadeEnter}>
      <h3 className={styles.mdH2}>
        <span className={styles.mdHMark}>//</span>
        {en ? '15 Modular Plug-ins: Permissions, Cost & Defaults' : '全部 15 项插件：默认状态、所需权限与花费总表'}
      </h3>
      <p className={styles.mdP}>
        {en
          ? 'Generated directly from protocol/plugins/plugins.json. Toggling any plug-in takes effect after restarting the background service (agentd).'
          : '本表直接读取 protocol/plugins/plugins.json 生成，始终与当前版本保持一致。启停任意插件开关后需重启后台服务生效。'}
      </p>
      <div className={styles.mdTableWrap}>
        <table className={styles.mdTable}>
          <thead>
            <tr>
              <th>{en ? 'FEATURE' : '功能'}</th>
              <th>{en ? 'DEFAULT' : '默认'}</th>
              {plugins && <th>{en ? 'NOW' : '当前'}</th>}
              <th>{en ? 'PERMISSIONS' : '系统权限'}</th>
              <th>{en ? 'COST' : '花费'}</th>
            </tr>
          </thead>
          <tbody>
            {PLUGINS.map((p) => {
              const sc = byId.get(p.id as PluginId);
              const perms = [...p.permissions, ...p.asks_permissions]
                .map((k) => PERM_LABEL[k]?.[en ? 'en' : 'zh'] ?? k)
                .join(' / ');
              return (
                <tr key={p.id}>
                  <td>
                    <button
                      type="button"
                      className={styles.mdLink}
                      onClick={() => sc && onOpenEntry(sc.docId)}
                    >
                      {sc ? (en ? sc.titleEn : sc.title) : p.id}
                    </button>
                  </td>
                  <td>{p.default ? (en ? 'On' : '开') : en ? 'Off' : '关'}</td>
                  {plugins && <td>{plugins[p.id as PluginId] ? (en ? 'ON' : '已开') : en ? 'OFF' : '未开'}</td>}
                  <td>{perms || (en ? 'None' : '无需权限')}</td>
                  <td>{COST_LABEL[p.cost]?.[en ? 'en' : 'zh'] ?? p.cost}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
