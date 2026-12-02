import { pluginKey, type PluginId } from '../../../shell/plugins';
import { Btn } from '../../../ui';
import { GameSeg } from '../../../ui/game';
import { useControls } from '../controls';
import { useSettings } from '../ctx';
import { REPLY_LANGUAGE } from '../fields';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import { SetSection } from '../SetSection';
import { Used } from './Kernel';
import { useProactiveSettings } from './SpeakCompanion';
import { SpeakWhenRow } from './SpeakWhen';

/** The switches a user turns on in the first days, most asked for first. */
const FEATURES: PluginId[] = ['screen_awareness', 'screen_reading', 'daily_brief', 'personal_agent'];

/**
 * 常用: the twenty rows changed most or needed on the first day, by the task they serve. A row whose control is a larger
 * block (voice service, kernel, account, hotkey, quiet hours) opens its place in 全部.
 */
export function CommonGroup() {
  const { model, ro, agentdOff, diag, goRow } = useSettings();
  const c = useControls();
  const ps = useProactiveSettings();
  const pi = model.value('kernel') === 'pi';
  const mute = model.value('mute');
  const used = diag.usage;
  const cap = typeof model.vals.capUsd === 'number' ? model.vals.capUsd : null;
  const open = (id: string) => (
    <Btn size="sm" go label={`前往「${labelOf(id)}」`} onClick={() => goRow(id)}>
      前往
    </Btn>
  );
  return (
    <>
      <SetSection title="交流">
        <SetRow
          id="mute"
          title={labelOf('mute')}
          control={
            <GameSeg
              variant="setting"
              label={labelOf('mute')}
              value={typeof mute === 'boolean' ? String(mute) : ''}
              options={[
                { value: 'false', label: '开启' },
                { value: 'true', label: '仅文字' },
              ]}
              disabled={ro}
              onChange={(v) => model.set('mute', v === 'true')}
            />
          }
        />
        <SetRow id="tts" title={labelOf('tts')} control={open('tts')} />
        <SetRow id="asr" title={labelOf('asr')} control={c.seg('asr')} />
        <SetRow id="replyLang" title={labelOf('replyLang')} control={c.select('replyLang', REPLY_LANGUAGE)} />
        <SpeakWhenRow ps={ps} disabled={ro || agentdOff} />
        <SetRow id="quiet_hours" title={labelOf('quiet_hours')} control={open('quiet_hours')} />
        <SetRow id="hk_ptt" title={labelOf('hk_ptt')} control={open('hk_ptt')} />
      </SetSection>
      <SetSection title="功能">
        {FEATURES.map((p) => (
          <SetRow key={p} id={pluginKey(p)} title={labelOf(pluginKey(p))} control={c.toggle(pluginKey(p))} />
        ))}
        <SetRow id="exclude" title={labelOf('exclude')} control={open('exclude')} />
      </SetSection>
      <SetSection title="AI">
        <SetRow id="kernel" title={labelOf('kernel')} control={open('kernel')} />
        {pi ? (
          <>
            <SetRow id="svc" title={labelOf('svc')} control={open('svc')} />
            <SetRow id="apikey" title={labelOf('apikey')} control={open('apikey')} />
          </>
        ) : (
          <SetRow id="acct" title={labelOf('acct')} control={open('acct')} />
        )}
        <SetRow
          id="capUsd"
          title={labelOf('capUsd')}
          control={
            <>
              {used && <Used label="今日已用费用" used={used.usd} cap={cap} text={`$${used.usd.toFixed(2)}`} />}
              {c.num('capUsd', { min: 0.01, max: 10000, nullable: true, prefix: '$' })}
            </>
          }
        />
      </SetSection>
      <SetSection title="显示与启动">
        <SetRow id="appTheme" title={labelOf('appTheme')} control={c.seg('appTheme')} />
        <SetRow id="uiZoom" title={labelOf('uiZoom')} control={c.slider('uiZoom')} />
        <SetRow id="capHide" title={labelOf('capHide')} control={c.toggle('capHide', labelOf('capHide'))} />
        <SetRow id="login" title={labelOf('login')} control={c.toggle('login')} />
      </SetSection>
    </>
  );
}
