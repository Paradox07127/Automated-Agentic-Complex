import { getBridge } from '../../../bridge';
import { hotkeyText } from '../../../bridge/platformText';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { REPLY_LANGUAGE } from '../fields';
import { optionsOf } from '../native';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';

/** 通用: how the app's own windows look (外观), the reply language, how the character shows on the desktop, and the login item. */
export function GeneralGroup() {
  const { model, native } = useSettings();
  const c = useControls();
  const windows = getBridge().platform === 'windows';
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
        <SetRow
          id="replyLang"
          title={labelOf('replyLang')}
          desc="角色回复、念出回复和识别你说话都用这种语言"
          info="跟随对话：按你最近一条消息的语言回复、念出和识别，还没有对话时用简体中文。按内核设置：回复语言交由执行内核自身配置决定，识别说话用系统语言。"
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
      </SetSection>

    </>
  );
}
