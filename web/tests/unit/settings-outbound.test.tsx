// 外部数据流向 says what leaves the computer; each reading it leaves out must not be sent.
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import i18n from '../../src/i18n';
import { PLUGINS, type PluginId } from '../../../protocol/plugins/plugins.generated.mts';
import { demoNative } from '../../src/mock/settings';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { runtimeView } from '../../src/pages/settings/ctx';
import type { Vals } from '../../src/pages/settings/fields';
import type { Native } from '../../src/pages/settings/native';
import { OutboundPlate } from '../../src/pages/settings/Outbound';
import { pluginKey } from '../../src/shell/plugins';
import { pluginsReset, setPlugins } from './plugins';
import { PERMISSIONS, SettingsHost, type SettingsHostProps } from './settingsHarness';

let native: Native;
beforeEach(async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative();
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

const QUIET = { kernel: 'codex', wintext: false, typing: false, shot: false, bgshot: false, agent_sessions: false, mask: true, voiceProvider: 'gsv_cpp' };
const plate = () => within(screen.getByRole('region', { name: '外发总览' }));
const node = (name: RegExp) => plate().getByRole('button', { name }).getAttribute('aria-label');

/** The plate with only these plug-ins running and saved on; returns the readings it says are sent, and where. */
function sent(ids: PluginId[], vals: Vals = {}, over: Partial<SettingsHostProps> = {}) {
  cleanup();
  const on = Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), ids.includes(p.id)]));
  setPlugins(on);
  render(
    <SettingsHost native={{ ...native, saved: { ...native.saved, ...on, ...QUIET, ...vals } as Native['saved'] }} {...over}>
      <OutboundPlate />
    </SettingsHost>,
  );
  return plate().queryAllByRole('button', { name: /：送到.+，前往设置$/ }).map((b) => b.getAttribute('aria-label')!.replace('，前往设置', ''));
}

const WINDOW = '屏幕上的文字和窗口标题：送到模型服务';
const SHOT = '截图：送到模型服务';
const ACTIVITY = '活动类别、今日使用时长和常用应用名：送到模型服务';
const ACTIONS = '最近的操作时间、操作类型和快捷键：送到模型服务';
const ALL_ON = { wintext: true, typing: true, shot: true, bgshot: true, agent_sessions: true };

it('lists each reading that leaves the computer, by the features that run and their switches', () => {
  for (const [ids, vals, want] of [
    [[], ALL_ON, []],
    [['screen_reading'], {}, [WINDOW]],
    [['computer_use'], { shot: true }, [WINDOW, SHOT]],
    [['screen_awareness'], { shot: true }, [ACTIVITY]],
    [['screen_awareness'], { wintext: null, bgshot: null }, [ACTIVITY]],
    [['screen_awareness'], { bgshot: true }, [ACTIVITY, '后台截图：送到模型服务']],
    [['screen_awareness'], { wintext: true }, [WINDOW, ACTIVITY, ACTIONS]],
    [['screen_reading', 'screen_awareness'], { shot: true, typing: true }, [WINDOW, '输入中的文字：送到模型服务', SHOT, ACTIVITY]],
    [['coding_sessions'], { agent_sessions: true }, ['智能体会话记录：送到模型服务']],
    [['screen_live'], {}, ['共享画面和发送的文字：送到协作模型']],
    [['personal_agent'], ALL_ON, [`${i18n.t('settings:feature.outbound.handoff')}：送到 Claude Code, Codex`]],
    [['external_access'], ALL_ON, ['记忆：送到外部程序']],
    [['external_access', 'screen_awareness'], { wintext: true }, [WINDOW, '记忆：送到外部程序', '近 24 小时的应用、窗口标题和网站域名：送到外部程序', ACTIVITY, ACTIONS]],
    [['voice'], { voiceProvider: 'openai_speech' }, ['语音（送去合成的文字）：送到语音合成服务']],
  ] as Array<[PluginId[], Vals, string[]]>)
    expect(sent(ids, vals).sort(), `${ids.join()} ${JSON.stringify(vals)}`).toEqual([...want].sort());
});

it('sends screenshots where the system has no screen recording permission, and none where it is refused', () => {
  const shots = (state: 'unsupported' | 'denied') => sent(['computer_use'], { shot: true }, { perms: PERMISSIONS.map((p) => (p.kind === 'screenRecording' ? { ...p, state } : p)) });
  expect(shots('unsupported')).toContain(SHOT);
  expect(shots('denied')).not.toContain(SHOT);
});

it('says a service stays on this computer only when the one that runs does', () => {
  sent(['voice'], { voiceProvider: 'breeze_cpp' });
  expect(node(/^语音合成服务：/)).toContain('本机，不外发');
  sent(['voice'], { voiceProvider: 'openai_speech' });
  expect(node(/^语音合成服务：/)).not.toContain('本机，不外发');
  const { chat } = WIRE_RUNTIME.routes;
  const pi = (local: boolean) => ({ runtime: runtimeView({ ...WIRE_RUNTIME, backend: 'pi', routes: { chat: { ...chat, backend: 'pi', local }, background: { ...chat, backend: 'pi', local } } }) });
  sent(['light_ai'], {}, pi(true));
  expect(node(/^模型服务：/)).toContain('本机，不外发');
  sent(['light_ai'], {}, pi(false));
  expect(node(/^模型服务：/)).not.toContain('本机，不外发');
});

type Routes = WireRuntimePublic['routes'];
const ENGINE = { acp_agent: null, runtime_source: 'local', executable: null, auth_source: 'existing_login', provider: '', model: '', effort: null } as const;
/** The background engine is the user's own pick, Claude Code, unless `wire` says otherwise. */
const engines = (background: Partial<Routes['background']>, chat: Partial<Routes['chat']> = {}, wire: Partial<WireRuntimePublic> = {}) => ({
  runtime: runtimeView({
    ...WIRE_RUNTIME, background: { ...ENGINE, backend: 'claude' }, ...wire,
    routes: { chat: { ...WIRE_RUNTIME.routes.chat, ...chat }, background: { ...WIRE_RUNTIME.routes.background, backend: 'claude', ...background } },
  }),
});
const CHAT = i18n.t('settings:outbound.chat');
const to = (list: string[], dest: string) => list.filter((l) => l.endsWith(`：送到${dest}`)).map((l) => l.replace(`：送到${dest}`, '')).sort();

it('draws a second engine for the background work, with the chat and the screen going to both', () => {
  const list = sent(['light_ai', 'screen_awareness'], { wintext: true, typing: true, bgshot: true }, engines({}));
  expect(to(list, '后台用的模型')).toEqual([CHAT, '后台截图', '屏幕上的文字和窗口标题', '最近的操作时间、操作类型和快捷键', '活动类别、今日使用时长和常用应用名', '输入中的文字'].sort());
  expect(to(list, '模型服务')).toEqual(to(list, '后台用的模型'));
  expect(node(/^模型服务：/)).toBe('模型服务：Codex，前往设置');
  expect(node(/^后台用的模型：/)).toBe('后台用的模型：Claude Code，前往设置');
  // The mask and the lists hold for both.
  expect(plate().getAllByRole('button', { name: /^发送前脱敏/ })).toHaveLength(1);
});

it('marks each engine on this computer by itself', () => {
  const pi = { backend: 'pi' as const, local: true };
  sent(['light_ai'], {}, engines({ backend: 'codex' }, pi, { backend: 'pi', background: { ...ENGINE, backend: 'codex' } }));
  expect(node(/^模型服务：/)).toContain('本机，不外发');
  expect(node(/^后台用的模型：/)).toBe('后台用的模型：Codex，前往设置');
  sent(['light_ai'], {}, engines(pi, {}, { background: { ...ENGINE, backend: 'pi' } }));
  expect(node(/^模型服务：/)).toBe('模型服务：Codex，前往设置');
  expect(node(/^后台用的模型：/)).toContain('本机，不外发');
});

it('names the service in force: Pi’s own provider, the ACP agent, and the engine that stands in for the saved one', async () => {
  sent(['light_ai'], {}, engines({ backend: 'pi' }, { backend: 'pi' }, { backend: 'pi', provider: 'deepseek', background: { ...ENGINE, backend: 'pi', provider: 'openai' } }));
  expect(node(/^模型服务：/)).toContain('Pi │ DeepSeek');
  expect(node(/^后台用的模型：/)).toContain('Pi │ OpenAI API');
  sent(['light_ai'], {}, engines({ backend: 'pi' }, { backend: 'acp' }, { backend: 'acp', acp_agent: 'goose', background: null }));
  expect(node(/^后台用的模型：/)).toMatch(/^后台用的模型：Pi │ /);
  sent(['light_ai'], {}, engines({ backend: 'acp' }, { backend: 'acp' }, { backend: 'acp', acp_agent: 'goose', background: { ...ENGINE, backend: 'acp', acp_agent: 'opencode' } }));
  await plate().findByRole('button', { name: /^模型服务：goose，/ });
  expect(node(/^后台用的模型：/)).toBe('后台用的模型：OpenCode，前往设置');
});

it('leaves out of the background lane what only the chat engine sees', () => {
  const shot = (ids: PluginId[], backend: Routes['chat']['backend']) => to(sent(ids, { shot: true }, engines({ backend: 'pi' }, { backend }, { backend, background: { ...ENGINE, backend: 'pi' } })), '后台用的模型');
  // A model of Codex may take no pictures: the other engine then describes them. Claude Code sees them itself.
  expect(shot(['screen_reading'], 'codex')).toEqual(['截图']);
  expect(shot(['screen_reading'], 'claude')).toEqual([]);
  expect(shot(['computer_use'], 'codex')).toEqual(['屏幕上的文字和窗口标题']);
});

it('sends what is watched to the background engine only while she may speak up by herself', () => {
  const watch = i18n.t('settings:feature.outbound.watch');
  const lanes = (speakUp: boolean) => ['模型服务', '后台用的模型'].map((dest) => to(sent(['watch_together', 'light_ai'], { speakUp }, engines({})), dest).includes(watch));
  expect(lanes(true)).toEqual([true, true]);
  expect(lanes(false)).toEqual([true, false]);
});

it('says nothing goes to an engine that is not ready', () => {
  const out = { ready: false, error: 'native_login_required' };
  let list = sent(['light_ai', 'screen_awareness'], {}, engines(out));
  expect(to(list, '后台用的模型')).toEqual([]);
  expect(to(list, '模型服务')).toContain(CHAT);
  expect(node(/^后台用的模型：/)).toBe('后台用的模型：Claude Code │ 未就绪，前往设置');
  list = sent(['light_ai', 'screen_awareness'], {}, engines({}, out));
  expect(to(list, '模型服务')).toEqual([]);
  expect(to(list, '后台用的模型')).toContain(CHAT);
  // A sign-in still being read is no fault: the engine gets its work.
  list = sent(['light_ai', 'screen_awareness'], {}, engines({ ready: false, error: 'product_login_checking' }));
  expect(to(list, '后台用的模型')).toContain(CHAT);
  expect(node(/^后台用的模型：/)).toBe('后台用的模型：Claude Code，前往设置');
});

it('keeps one lane while one engine does both', () => {
  sent(['light_ai'], {}, engines({ backend: 'codex' }, {}, { background: { ...ENGINE, backend: 'codex', model: 'mini' } }));
  expect(plate().queryByRole('button', { name: /^后台用的模型：/ })).toBeNull();
  // Background work on the chat engine runs without a readiness check, so nothing here says it is not sent.
  const out = { backend: 'codex' as const, ready: false, error: 'native_login_required' };
  const list = sent(['light_ai'], {}, engines(out, out, { background: null }));
  expect(to(list, '模型服务')).toEqual([CHAT]);
  expect(node(/^模型服务：/)).toBe('模型服务：Codex，前往设置');
});
