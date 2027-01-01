// Motion capture from the screen as ops/character.ts drives it: the sources offered, the picture taken and her live pose.
import { BrowserWindow, desktopCapturer, systemPreferences } from 'electron';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { BridgeFailure } from '../../common/bridge.ts';
import type { Part } from '../../common/capture.ts';
import type { HostLink, LivePosePayload } from '../renderer/link.ts';
import type { FrameHub } from './frames.ts';

interface Ports {
  frames: FrameHub | null;
  link: Pick<HostLink, 'hidden' | 'avatarWindowNumber' | 'sendLivePose' | 'following'>;
  /** agentd runs with the motion_capture plug-in. */
  enabled(): boolean;
  /** `active` was set. */
  changed(): void;
}

export class MocapLive {
  active = false;
  private endedAt = 0;
  private offered = new Set<string>();
  private readonly o: Ports;

  constructor(ports: Ports) {
    this.o = ports;
  }

  captureRecent(): boolean { return this.active || Date.now() - this.endedAt < 3000; }

  /** Null while the screen must not be followed. */
  private get frames(): FrameHub | null { return this.o.enabled() && !this.o.link.hidden ? this.o.frames : null; }

  // A pending refresh still owns the old set, even if the plug-in is turned back on before it answers.
  clearSources(): void { this.offered = new Set(); }

  async listSources(): Promise<{ id: string; name: string; kind: 'screen' | 'window'; thumbnailDataUrl: string }[]> {
    this.clearSources();
    const offered = this.offered;
    const { frames } = this;
    if (!frames || frames.closed()) return [];
    const current = () => offered === this.offered && this.frames === frames;
    const sources = await desktopCapturer.getSources({ types: ['window', 'screen'], thumbnailSize: { width: 240, height: 150 }, fetchWindowIcons: false })
      .catch((e: unknown) => {
        // Electron's error is the same without the grant.
        throw new BridgeFailure(systemPreferences.getMediaAccessStatus('screen') === 'granted' ? 'capture_unavailable' : 'permission_denied', errorText(e), e);
      });
    if (!current()) return [];
    const avatarWindow = this.o.link.avatarWindowNumber;
    const own = [...BrowserWindow.getAllWindows().map((w) => w.getMediaSourceId()), ...(avatarWindow != null ? [`window:${avatarWindow}:0`] : [])];
    const allowed = await frames.filterMotionSources(sources, own);
    if (!current()) return [];
    const choices = allowed.map((s) => ({
      id: s.id,
      name: s.name || s.id,
      kind: s.id.startsWith('screen:') ? 'screen' as const : 'window' as const,
      thumbnailDataUrl: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL(),
    }));
    for (const { id } of choices) offered.add(id);
    return choices;
  }

  async start(stream: string, id: string): Promise<void> {
    if (!this.frames || !this.offered.has(id)) throw new Error('capture_unavailable');
    await this.frames.startMotion(stream, id);
  }

  async frame(stream: string, part: Part, whole: boolean): Promise<{ jpeg: Uint8Array; whole?: Uint8Array; dt: number; at: number; time: number }> {
    if (!this.frames) throw new Error('stream_ended');
    return this.frames.motionFrame(stream, part, whole);
  }

  stop(stream: string): void { this.o.frames?.stopMotion(stream); }

  /** A pose may still be on its way when the page that follows is gone. */
  sendLivePose(pose: LivePosePayload): boolean {
    return (this.active || !pose.active) && this.o.link.sendLivePose(pose);
  }

  setActive(active: boolean): void {
    if (!active && this.active) this.endedAt = Date.now();
    this.active = active;
    if (!active) this.setHeld(false);
    this.o.changed();
  }

  /** Whether somebody in the picture moves her body, as agentd judges it. */
  setHeld(on: boolean): void { this.o.link.following = on; }
}
