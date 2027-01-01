// The desktop commands' global hot keys as index.ts starts them:
// 屏幕识读, 显示 / 隐藏角色, 临时全部点穿, 快捷轮盘, 读取选中文字, 快速输入, the dance keys and 按一下说话. 按住说话's is the helper's (common/push-to-talk.ts).
import { current, settingValues } from '../../common/settings.ts';
import { shellPlatform } from '../platform/index.ts';
import { GlobalHotkeys, type HotkeyPorts, type SelectionCommand, selectionCommand } from '../../common/desktop-hotkey.ts';
import type { ContextCapturer } from '../context/capturer.ts';

const DANCE_HOTKEYS = ['toggle', 'next', 'previous', 'stop'] as const;
export type DanceHotkey = typeof DANCE_HOTKEYS[number] | 'page';

export interface ShellHotkeysOptions {
  /** globalShortcut. */
  shortcut: Pick<HotkeyPorts, 'register' | 'unregister'>;
  /** config.json as saved now; `{}` when it cannot be read. */
  settings(): Record<string, unknown>;
  /** The screen context capturer; without one neither 屏幕识读 nor 读取选中文字 registers, as both read the user's windows. */
  context: Pick<ContextCapturer, 'look' | 'readSelection'> | null;
  /** 屏幕识读 is on but no plug-in that answers: both keys register without `context` and their press says so. */
  unanswered?(): void;
  avatarHidden(): boolean;
  setHidden(hidden: boolean, reason: string, atOnce: boolean): void;
  /** The desktop panels' 快速输入 open, with what it opens with; null without the panels. */
  quickInput(): ((first?: SelectionCommand) => void) | null;
  toggleClickThrough(): void;
  /** The desktop panels' command layer; absent, or null, without the panels. */
  commandRing?(): { readonly wheelOpen: boolean; open(): void; close(): void } | null;
  /** A dance key's press: what it does with the desktop's dance, or `page`, the dance page. */
  dance(what: DanceHotkey): void;
  /** 按一下说话's press. */
  talk(): void;
  log(line: string): void;
  /** A system notification. */
  notify(title: string, body: string): void;
  /** HotkeyPorts.kept. */
  kept(key: string, name: string): void;
}

export interface ShellHotkeys {
  /** Settings saved hot key `key` as `name`. */
  saved(key: string, name: string): void;
  /** Voice can record now (its plug-in on and agentd running): 按一下说话's key is registered only then. */
  talk(on: boolean): void;
  /** The dance plug-in is on: the dance keys are registered only then, but for the page's. */
  dance(on: boolean): void;
  /** The names that did not register (no hot key, or another program holds it), by config.json key. */
  failed(): Record<string, string>;
  stop(): void;
}

/** The hot keys a config.json without them gets: the settings table's defaults. */
const DEFAULTS = current({}, null, shellPlatform()).values;

/** Registers the hot keys at once, with one notification for those refused. */
export function shellHotkeys(o: ShellHotkeysOptions): ShellHotkeys {
  const keys = new GlobalHotkeys({ ...o.shortcut, log: o.log, notify: o.notify, platform: shellPlatform(),
    kept: (key, name) => {
      if (names.has(key)) names.set(key, name);
      o.kept(key, name);
    } });
  const saved = o.settings();
  const nameOf = (key: string) => (typeof saved[key] === 'string' ? saved[key] : DEFAULTS[key]) as string;
  const register = (key: string, action: () => void) => keys.register(key, nameOf(key), action);
  /** The saved names of the keys held only while their plug-in works. */
  const danceKeys = DANCE_HOTKEYS.map((what) => `hotkey_dance_${what}`), names = new Map(['hotkey_talk', ...danceKeys].map((key) => [key, nameOf(key)]));
  const { context, unanswered } = o;
  if (context) register('hotkey_look', () => { void context.look(); });
  else if (unanswered) register('hotkey_look', unanswered);
  register('hotkey_toggle_avatar', () => o.setHidden(!o.avatarHidden(), 'user', true));
  register('hotkey_click_through', () => o.toggleClickThrough());
  // Without the panels there is no wheel to toggle.
  register('hotkey_radial_menu', () => {
    const ring = o.commandRing?.();
    if (!ring) return;
    if (ring.wheelOpen) {
      o.log('COMMAND_RING source=hotkey action=close');
      return ring.close();
    }
    o.log('COMMAND_RING source=hotkey action=open');
    ring.open();
  });
  /** The last reading of a selection, or the end of these keys; only the newest opens the box. */
  let selection = 0;
  if (context) {
    register('hotkey_selection', () => {
      const open = o.quickInput();
      if (!open) return o.log('SELECTION no_web_desktop');
      const serial = ++selection;
      void context.readSelection().then(({ decision, app }) => { if (serial === selection) open(selectionCommand(decision, app)); });
    });
  } else if (unanswered) register('hotkey_selection', unanswered);
  let danceOn = settingValues(saved)['plugins.dance'] !== false;
  for (const what of DANCE_HOTKEYS) keys.register(`hotkey_dance_${what}`, danceOn ? nameOf(`hotkey_dance_${what}`) : '', () => o.dance(what));
  register('hotkey_dance_page', () => o.dance('page'));
  register('hotkey_quick_input', () => o.quickInput()?.());
  let talkOn = false;
  // Claimed for a moment, so that the one notification names it too; `talk` holds it while voice can record.
  keys.register('hotkey_talk', settingValues(saved)['plugins.voice'] === false ? '' : nameOf('hotkey_talk'), () => o.talk());
  keys.tell();
  keys.update('hotkey_talk', '');
  return {
    saved: (key, name) => {
      if (names.has(key)) names.set(key, name);
      if (keys.has(key) && (!names.has(key) || (key === 'hotkey_talk' ? talkOn : danceOn))) keys.saved(key, name);
    },
    talk: (on) => {
      if (on === talkOn) return;
      talkOn = on;
      keys.update('hotkey_talk', on ? names.get('hotkey_talk')! : '');
      keys.tell();
    },
    dance: (on) => {
      if (on === danceOn) return;
      danceOn = on;
      for (const key of danceKeys) keys.update(key, on ? names.get(key)! : '');
      keys.tell();
    },
    failed: () => Object.fromEntries(keys.failed),
    stop: () => {
      selection += 1;
      keys.stop();
    },
  };
}

/** The names that did not register by config.json key, with 按住说话's refused name. */
export function unregisteredHotkeys(hotkeys: ShellHotkeys | null, voice: string | null): Record<string, string> {
  return { ...hotkeys?.failed(), ...(voice !== null && { voice_hotkey: voice }) };
}
