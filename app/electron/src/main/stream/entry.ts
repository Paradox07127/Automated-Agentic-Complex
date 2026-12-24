// The desktop wheel may ask for a start. Only the host may present consent and start capture, on the saved scope.
// A panel can come to the front without deciding an approval or recording a microphone.
import type { Rectangle } from 'electron';
import type { AgentdApi } from '../../common/c6.ts';
import type { CollaborationAction } from '../../common/desktop-action.ts';
import type { HelperAnswer } from '../../common/push-to-talk.ts';

export type Scope = 'display' | 'window';
type SharingIssue = 'disabled' | 'paused' | 'grants' | 'key' | 'connection' | 'limit' | 'busy' | 'ended' | 'denied' | 'model';
interface Ports {
  client: Pick<AgentdApi, 'json'>;
  enabled(): boolean;
  paused(): boolean;
  focus(): boolean;
  permissions(): Promise<HelperAnswer<'permissions.status'>>;
  /** The saved `live_scope`. */
  scope(): Scope;
  /** The user accepted the first-start notice once. chat: the one that names the chat's model, used without an OpenAI key. */
  consented(chat: boolean): boolean;
  /** The first-start notice for `scope`; true when the user accepted it. */
  notice(scope: Scope, chat: boolean): Promise<boolean>;
  consent(chat: boolean): void;
  inform(problem: SharingIssue): void;
}

function problem(code: unknown): SharingIssue {
  switch (code) {
    case 'missing_api_key': case 'chat_unavailable': return 'model';
    case 'invalid_key': case 'secret_store_unavailable': return 'key';
    case 'rate_limit': case 'quota': return 'limit';
    case 'model_denied': return 'denied';
    case 'paused': return 'paused';
    case 'starting': case 'already_sharing': return 'busy';
    case 'permission_denied': return 'grants';
    case 'plugin_off': return 'disabled';
    default: return 'connection';
  }
}

export function collaborationEntry(p: Ports) {
  let request: object | null = null;
  const granted = (value: unknown) => value === 'granted' || value === 'notApplicable';
  /** `current`: a panel's restart is dropped once this says that panel is gone. */
  return async (op: CollaborationAction, options?: { current(): boolean }): Promise<void> => {
    if (op === 'focus') {
      if (!p.focus()) p.inform('ended');
      return;
    }
    if (op === 'stop') {
      request = null;
      const stopped = await p.client.json('POST', '/live/stop').catch(() => null);
      if (stopped?.status !== 200) p.inform('connection');
      return;
    }
    if (request) return;
    const ticket = request = {};
    const check = () => {
      if (ticket !== request || options?.current() === false) return false;
      if (!p.enabled()) { p.inform('disabled'); return false; }
      if (p.paused()) { p.inform('paused'); return false; }
      return true;
    };
    try {
      const scope = p.scope();
      if (!check()) return;
      const key = await p.client.json('GET', '/live/key');
      if (!check()) return;
      if (key.status !== 200) return p.inform(problem(key.body?.error));
      const chat = key.body?.has_key !== true && key.body?.shared !== true;
      if (chat && key.body?.chat !== true) return p.inform('model');
      const ready = async () => {
        const grants = await p.permissions();
        if (!check()) return false;
        if (grants.ok && granted(grants.result.screenRecording) && granted(grants.result.accessibility)) return true;
        p.inform('grants');
        return false;
      };
      if (!await ready()) return;
      if (!p.consented(chat)) {
        if (!await p.notice(scope, chat) || !check()) return;
        p.consent(chat);
        if (!await ready()) return;
      }
      const result = await p.client.json('POST', '/live/start', { scope });
      if (request === ticket && result.status !== 200 && result.body?.error !== 'stopped') p.inform(problem(result.body?.error));
    } catch {
      if (request === ticket) p.inform('connection');
    } finally {
      if (request === ticket) request = null;
    }
  };
}

/** Initial placement only. Never move an open review or a panel positioned by its user. */
export function panelLocation(area: Rectangle, size: Pick<Rectangle, 'width' | 'height'>, avoid: Rectangle[]) {
  const { width, height } = size;
  const dx = Math.max(0, area.width - width), dy = Math.max(0, area.height - height);
  let least = Infinity, best = { x: area.x, y: area.y };
  for (const edge of [Math.max(0, dy - 12), Math.min(12, dy)]) {
    for (const side of [Math.floor(dx / 2), Math.min(12, dx), Math.max(0, dx - 12)]) {
      const x = area.x + side, y = area.y + edge;
      const covered = avoid.reduce((n, r) =>
        n + Math.max(0, Math.min(x + width, r.x + r.width) - Math.max(x, r.x)) *
          Math.max(0, Math.min(y + height, r.y + r.height) - Math.max(y, r.y)), 0);
      if (covered < least) { least = covered; best = { x, y }; }
      if (!covered) return best;
    }
  }
  return best;
}
