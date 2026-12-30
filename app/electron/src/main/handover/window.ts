import type { HelperY } from '../../common/attention.ts';
import type { WindowCommand } from '../../common/handover.ts';
import { i18n } from '../../common/i18n.ts';
import { isObject } from '../../common/json.ts';
import type { Point } from '../../common/placement.ts';
import { DEFAULT_PLUGINS } from '../../common/plugins.ts';
import { askKey } from '../../common/settings.ts';
import { shellPlatform } from '../platform/index.ts';
import { allowsRequest, contextPolicy } from '../../common/screen-context.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';

interface WindowPorts {
  helper: HelperPort;
  settings(): Record<string, unknown>;
  helperY: HelperY;
  mainHeight(): number;
  desktop(): { notice(text: string): void; openQuickInput(first: WindowCommand): void } | null;
}

/** Each key's name in `input.modifiers`. */
const HELD = { command: 'meta', option: 'alt', shift: 'shift' } as const;

export async function dragRelease(o: WindowPorts, at: Point, excludedPids: readonly number[]): Promise<void> {
  const modifiers = await o.helper.request('input.modifiers');
  if (!modifiers.ok || modifiers.result[HELD[askKey(o.settings(), shellPlatform())]] !== true) return;
  const say = (text: string) => o.desktop()?.notice(text);
  const allowed = () => {
    const settings = o.settings(), plugins = settings.plugins;
    if (!allowsRequest(contextPolicy(settings), 'text')) {
      say(i18n.t('appCommon:handover.textOff'));
      return false;
    }
    const reading = isObject(plugins) && typeof plugins.screen_reading === 'boolean' ? plugins.screen_reading : DEFAULT_PLUGINS.screen_reading;
    if (!reading) say(i18n.t('appCommon:handover.readingOff'));
    return reading;
  };
  if (!allowed()) return;
  const found = await o.helper.request('windows.at_point', { point: { x: at.x, y: o.helperY(at.y, 0, o.mainHeight()) },
    exclude_pids: [...excludedPids] });
  if (!allowed()) return;
  const window = found.ok ? found.result.window : null;
  if (window) o.desktop()?.openQuickInput({ kind: 'window', windowId: window.window_id, pid: window.pid, title: window.title ?? null,
    app: window.app_name ?? null, bundleId: window.app_id ?? null });
  else say(i18n.t('appCommon:handover.noWindow'));
}
