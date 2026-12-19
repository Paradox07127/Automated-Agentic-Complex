import { Btn } from './Btn';
import { FootBar } from './game/FootBar';
import { SecHead } from './SecHead';
import { SRow, SRowFoot, type SRowFootScopeProps, type SRowProps } from './SRow';
import { Select } from './Select';
import { Switch } from './Switch';

export const SRowDemos: Array<{ name: string; props: SRowProps }> = [
  { name: 'toggle', props: { id: 'observe', title: '观察电脑上的活动', desc: '总开关。关掉后「看到的」不再更新', control: <Switch checked label="观察电脑上的活动" /> } },
  { name: 'backend', props: { id: 'wintext', title: '窗口文字', desc: '关闭会删除已收集内容', effect: 'backend', pending: true, control: <Switch checked={false} label="窗口文字" /> } },
  {
    name: 'character',
    props: {
      id: 'proactive',
      title: '主动程度',
      tip: '多久主动开口一次',
      effect: 'character',
      control: <Select label="主动程度" value="适中" options={[{ value: '安静', label: '安静' }, { value: '适中', label: '适中' }, { value: '活跃', label: '活跃', risky: true }]} />,
    },
  },
  { name: 'disabled', props: { id: 'shot', title: '附上截图', desc: '提问时带上当前窗口的截图', disabled: true, disabledReason: '屏幕录制未允许', control: <Switch checked={false} label="附上截图" /> } },
  { name: 'sub', props: { id: 'shot-sub', title: '只截前台窗口', indent: true, descTone: 'attention', desc: '要先打开「附上截图」', control: <Switch checked label="只截前台窗口" /> } },
  { name: 'extra', props: { id: 'scope', title: '资料范围', desc: '角色能读的文件夹', tall: true, control: '2 个文件夹', children: '~/Documents/周报 │ ~/Endfield/app' } },
  { name: 'selected', props: { id: 'batt', title: '使用电池供电时降低帧率', desc: '接上电源后自动恢复', selected: true, control: <Switch checked label="使用电池供电时降低帧率" /> } },
  { name: 'subtitle', props: { id: 'speak', title: '开口说话', subtitle: '说话时嘴型跟着声音动', control: <Switch checked label="开口说话" /> } },
  { name: 'subtitle-warn', props: { id: 'gpu', title: '高画质阴影', subtitle: '笔记本上会明显更费电', subtitleTone: 'warn', control: <Switch checked label="高画质阴影" /> } },
  { name: 'subtitle-danger', props: { id: 'wipe', title: '保留窗口文字', subtitle: '关掉会删除已收集内容', subtitleTone: 'danger', control: <Switch checked={false} label="保留窗口文字" /> } },
  { name: 'dark', props: { id: 'wave', title: '挥手打招呼', subtitle: '点角色时随机播放', tone: 'dark', control: <Switch checked label="挥手打招呼" /> } },
];

const QUALITY = [
  { value: '低', label: '低' },
  { value: '中', label: '中' },
  { value: '高', label: '高（默认）' },
];

export const SRowFootScopeDemos: Array<{ name: string; props: SRowFootScopeProps }> = [
  {
    name: 'foot',
    props: {
      children: (
        <>
          <SecHead hue="yellow" title="画质与性能" />
          <SRow id="foot-quality" title="画质总档" desc="越高越费电，笔记本上建议选「中」" selected control={<Select label="画质总档" value="高" options={QUALITY} />} />
          <SRow id="foot-batt" title="使用电池供电时降低帧率" desc="接上电源后自动恢复到原来的帧率" control={<Switch checked label="使用电池供电时降低帧率" />} />
          <SRow id="foot-size" title="角色大小" subtitle="只影响桌面上的角色" desc="拖动桌面上的角色边缘也能改" control="100%" />
          <FootBar
            label="画质与性能"
            hint={<SRowFoot />}
            actions={
              <Btn variant="secondary" size="sm">
                恢复默认
              </Btn>
            }
          />
        </>
      ),
    },
  },
];
