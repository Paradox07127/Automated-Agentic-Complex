import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { hotkeyText } from '../../../bridge/platformText';
import { Btn, RadioDot, RadioDotGroup, Switch } from '../../../ui';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { REPLY_LANGUAGE } from '../fields';
import { optionsOf } from '../native';
import { labelOf, useRowShown } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { Slab } from '../Slab';
import styles from '../groups.module.css';

const NOTIFY: Array<[id: string, label: string, note: string]> = [
  ['n_done', '完成', '任务已完成'],
  ['n_appr', '待批准', '仅作用于审批卡'],
  ['n_err', '出错', '任务执行出错'],
  ['n_brief', '简短消息', '进度摘要消息'],
  ['n_remind', '提醒', '已设定的提醒事项'],
];

/** 通用: how the app's own windows look (外观), the reply language, how the character shows on the desktop, the login item, and how
 *  notices reach you. */
export function GeneralGroup() {
  const { t } = useTranslation('settings');
  const { model, ro, native, perms, recheckPerms } = useSettings();
  const c = useControls();
  const shown = useRowShown();
  const bridge = getBridge();
  const windows = bridge.platform === 'windows';
  const [desktopShortcut, setDesktopShortcut] = useState<boolean | null>(null);
  const [changingShortcut, setChangingShortcut] = useState(false);
  useEffect(() => {
    if (!windows) return;
    let active = true;
    void bridge.settings.desktopShortcut().then((enabled) => {
      if (active) setDesktopShortcut(enabled);
    }).catch(() => {
      if (active) setDesktopShortcut(null);
    });
    return () => { active = false; };
  }, [bridge, windows]);
  async function changeDesktopShortcut(on: boolean) {
    setChangingShortcut(true);
    try {
      setDesktopShortcut(await bridge.settings.desktopShortcut(on));
    } catch {
      model.notify({ message: '无法更改桌面快捷方式。请检查桌面上是否有同名文件。', severity: 'warning' });
    } finally {
      setChangingShortcut(false);
    }
  }
  const notifyLevels = optionsOf(native?.rows.n_done);
  // The shell's reason when this system draws no window glass: the row then offers 不透明 only.
  const noGlass = native?.statuses.winBg;
  const opaque = optionsOf(native?.rows.winBg).filter((o) => o.value === 'opaque');
  const glass = model.value('winBg') === 'glass';
  const hkHide = String(model.value('hk_hide') ?? native?.rows.hk_hide?.default ?? '');
  const capHideDesc = windows
    ? '启用渲染器屏幕采集保护（本机仍可见，截屏与屏幕共享中隐藏）；修改后需重启角色渲染进程生效'
    : `检测到屏幕录制或共享时自动隐藏一次${hkHide ? `，按 ${hotkeyText(hkHide)} 重新显示` : ''}`;
  return (
    <>
      <SetSection title="外观">
        <SetRow id="appTheme" title={labelOf('appTheme')} desc="选择「跟随系统」时将自动匹配系统浅色/深色模式" info="统一作用于主窗口、桌面气泡与面板、菜单及系统对话框。" control={c.seg('appTheme')} />
        <SetRow
          id="winBg"
          title={labelOf('winBg')}
          desc={noGlass ?? '磨砂模式可透出窗口下方桌面背景，不透明模式使用纯色背景'}
          info={windows
            ? '系统关闭「透明效果」或开启「高对比度」时将按不透明显示。对话框、菜单与卡片始终为实色底，不影响文字可读性。'
            : '系统开启「降低透明度」时将按不透明显示。对话框、菜单与卡片始终为实色底，不影响文字可读性。'}
          disabled={noGlass != null}
          disabledReason={noGlass}
          control={c.seg('winBg', noGlass != null ? opaque : undefined, noGlass != null)}
        />
        <SetRow
          id="glassAlpha"
          title={labelOf('glassAlpha')}
          desc="强度越高，底色遮盖程度越高，文字对比度越清晰"
          info="数值为窗口底色的遮盖强度（%）；面板与卡片背景不受此项影响。"
          disabled={!glass}
          disabledReason="窗口背景为不透明模式时不生效"
          control={c.slider('glassAlpha', !glass)}
        />
        <SetRow
          id="reduceMotion"
          title={labelOf('reduceMotion')}
          desc="开启后将关闭切页、展开及按键反馈等过渡动画"
          info={windows
            ? '「跟随系统」将读取系统的「动画效果」设置；选择「开启」时将强制停用动效。此设置仅作用于主窗口。'
            : '「跟随系统」将读取系统的「减弱动态效果」设置；选择「开启」时将强制停用动效。此设置仅作用于主窗口。'}
          control={c.seg('reduceMotion')}
        />
        <SetRow id="uiZoom" title={labelOf('uiZoom')} desc="等比例缩放主窗口内的文字与控件尺寸" info="仅作用于主窗口；桌面上的角色、气泡与浮窗保持原有尺寸。" control={c.slider('uiZoom')} />
      </SetSection>

      <SetSection title="语言">
        <SetRow id="uiLang" title={labelOf('uiLang')} desc={t('general.uiLang.desc')} info={t('general.uiLang.info')} control={c.select('uiLang')} />
        <SetRow
          id="replyLang"
          title={labelOf('replyLang')}
          desc="角色回复、念出回复和识别你说话都用这种语言"
          info="跟随对话：按你最近一条消息的语言回复、念出和识别，还没有对话时用界面语言。按内核设置：回复语言交由执行内核自身配置决定，识别说话用界面语言。"
          control={c.select('replyLang', REPLY_LANGUAGE)}
        />
      </SetSection>

      <SetSection title="桌面显示">
        <SetRow id="capHide" title={labelOf('capHide')} desc={capHideDesc} control={c.toggle('capHide', labelOf('capHide'))} />
        <SetRow id="switchTitle" title={labelOf('switchTitle')} desc="切换角色时在所在屏幕中央短暂展示角色名称标题" control={c.toggle('switchTitle')} />
      </SetSection>

      <SetSection title="启动">
        <SetRow
          id="login"
          title={labelOf('login')}
          desc={
            native?.statuses.login ??
            (model.value('login') === true
              ? windows
                ? '已在系统「启动应用」中启用开机自启'
                : '已在系统「登录项」中允许自启'
              : '已关闭')
          }
          control={c.toggle('login')}
        />
        {desktopShortcut !== null && (
          <SetRow id="desktopShortcut" title={labelOf('desktopShortcut')} desc="在桌面上添加或移除打开应用的图标"
            control={<Switch checked={desktopShortcut} label="桌面快捷方式" disabled={ro || changingShortcut}
              onChange={(on) => void changeDesktopShortcut(on)} />} />
        )}
      </SetSection>

      <SetSection title="通知送达">
        <Slab id="n_done" label="各类通知">
          {/* One radio group per kind; each dot's name carries its column's level, so the head is not read out. */}
          <div className={styles.mx} role="group" aria-label="各类通知">
            <span className={styles.mxHead} aria-hidden="true">
              <span />
              {notifyLevels.map((o) => (
                <span key={o.value}>{o.label}</span>
              ))}
            </span>
            {NOTIFY.filter(([id]) => shown(id)).map(([id, label, note]) => {
              const value = model.value(id);
              const known = notifyLevels.some((o) => o.value === value);
              return (
                <RadioDotGroup key={id} label={label} id={id === 'n_done' ? undefined : `set-${id}`} className={styles.mxRow} data-row={id}>
                  <span className={styles.mxK}>
                    {label}
                    <small>{note}</small>
                  </span>
                  {notifyLevels.map((o, i) => (
                    <span key={o.value} className={styles.mxCell}>
                      <RadioDot
                        label={`${label}：${o.label}`}
                        checked={value === o.value}
                        tabStop={known ? value === o.value : i === 0}
                        disabled={ro}
                        onSelect={() => model.set(id, o.value)}
                      />
                    </span>
                  ))}
                </RadioDotGroup>
              );
            })}
          </div>
        </Slab>
        <SetRow
          id="sysnotify"
          title={labelOf('sysnotify')}
          desc="角色隐藏或前台应用全屏时改为通过系统通知中心送达"
          control={<Switch checked={model.value('sysnotify') === true} label={labelOf('sysnotify')} disabled={ro} onChange={(on) => void sysNotify(on)} />}
        />
        <SetRow
          id="testcard"
          title={labelOf('testcard')}
          desc="在桌面角色旁展示测试卡片，以校验位置与提示音效果"
          control={
            <>
              <Btn onClick={() => void testCard('test_approval_card', '测试审批卡')}>测试审批卡</Btn>
              <Btn onClick={() => void testCard('test_announcement', '测试消息')}>测试消息</Btn>
            </>
          }
        />
      </SetSection>
    </>
  );
  /** Turning it on asks for the notification grant once, which also lists the app in the system's notification settings. */
  async function sysNotify(on: boolean) {
    model.set('sysnotify', on);
    if (!on || perms.find((p) => p.kind === 'notifications')?.state !== 'notDetermined') return;
    await bridge.permissions.request('notifications');
    await recheckPerms('notifications');
  }
  async function testCard(action: 'test_approval_card' | 'test_announcement', what: string) {
    try {
      await bridge.app.action(action);
      model.notify({ message: `${what}已显示在桌面角色旁` });
    } catch (e) {
      const detail = (e as { detail?: string } | null)?.detail;
      model.notify({ message: detail || `无法显示${what}，请先确保角色已在桌面显示`, severity: 'warning' });
    }
  }
}
