// The computer control host as index.ts starts it: its ports over the helper, config.json and the blacklist file.
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { controlEndpoint } from '../../common/agentd.ts';
import type { ComputerUseActivity, ControlEnabled } from '../../common/computer-control.ts';
import type { Config } from '../../common/config.ts';
import type { BlacklistFile } from '../attention/blacklist.ts';
import { shellPlatform } from '../platform/index.ts';
import { ControlHost, type ControlPorts } from './host.ts';

export interface ShellControlOptions {
  /** The shell's arguments: `--no-attention` (test and host runs) starts no control, so no window is read or acted on,
   *  unless `--control` asks for it: control reads only the window agentd names. */
  argv: readonly string[];
  helper: ControlPorts['helper'];
  sharedCrop?: ControlPorts['sharedCrop'];
  /** Shared blacklist file. */
  blacklist: BlacklistFile;
  supportDir: string;
  configPath: string;
  /** config.json at `path` as validated now (loadConfig); throws while it does not load. */
  saved(path: string): Pick<Config, 'plugins' | 'shareScreenshots'>;
  /** This shell's processes, never a target. */
  ownPids(): readonly number[];
  panelFocused: ControlPorts['panelFocused'];
  log(line: string): void;
  /** Each published state, for the stack card and `desktop.onState`. */
  onState?(state: ComputerUseActivity): void;
}

/** The `screen_reading` and `computer_use` plug-ins and `share_screenshots` as the host reads them: config.json is loaded
 *  again only when its mtime, size or inode changes; all off while it is missing or does not load. */
export function savedPlugins(path: string, saved: ShellControlOptions['saved']): () => ControlEnabled {
  const OFF: ControlEnabled = { read: false, act: false, images: false };
  let stamp: string | null = null, enabled = OFF;
  return () => {
    let now: string;
    try {
      const st = statSync(path, { bigint: true });
      now = `${st.mtimeNs}:${st.size}:${st.ino}`;
    } catch {
      stamp = null;
      enabled = OFF;
      return enabled;
    }
    if (now !== stamp) {
      try {
        const { plugins, shareScreenshots } = saved(path);
        enabled = { read: plugins.screen_reading || plugins.computer_use, act: plugins.computer_use, images: shareScreenshots };
      } catch {
        enabled = OFF;
      }
      stamp = now;
    }
    return enabled;
  };
}

/** Idle until the helper's first hello, which asks for the endpoint; null with `--no-attention` and no `--control`. */
export function shellControl(o: ShellControlOptions): ControlHost | null {
  if (o.argv.includes('--no-attention') && !o.argv.includes('--control')) return null;
  const host = new ControlHost({
    helper: o.helper, sharedCrop: o.sharedCrop, endpoint: controlEndpoint(o.supportDir, shellPlatform(), process.getuid?.() ?? 0), enabled: savedPlugins(o.configPath, o.saved),
    blacklist: () => o.blacklist.rules(), ownPids: o.ownPids, panelFocused: o.panelFocused, now: Date.now,
    sleep: (ms, signal) => delay(ms, undefined, { signal }).catch(() => {}), newId: () => randomUUID(), log: o.log,
  });
  if (o.onState) host.onState = o.onState;
  return host;
}
