// Defines `window.agenticComplex` in the page's world before its scripts run; every op goes to the main process. In the main
// window it also draws the character page's live preview (src/main/preview/window.ts).
import { contextBridge, ipcRenderer, sharedTexture, webUtils } from 'electron';
import { installCollaboration } from './collaboration.ts';
import { MEDIA_ROLE, PANEL_ROLE } from '../common/capture.ts';
import { installCapture } from './capture.ts';
import { MAX_SCOPE_FILES, pastedImages } from '../common/adoption.ts';
import { applyPage, type PageAppearance } from '../common/appearance.ts';
import { boot as buildBoot, type Boot, type Reply, type Surface } from '../common/bridge.ts';
import type { ShellPlatform } from '../common/config.ts';
import {
  APPEARANCE_CHANNEL, BRIDGE_BOOT, LANGUAGE_CHANNEL, BRIDGE_INVOKE, BRIDGE_PUSH, FILES_ADOPT, FILES_PASTE, FILES_RELEASE, PREVIEW_CLEAR, PREVIEW_HIDE,
  PREVIEW_PLACE,
} from '../common/channels.ts';
import { HTML_LANG, type UiLanguage } from '../common/language.ts';
import { installBridge, type Push } from '../common/shim.ts';

/** Frames from the main process, fitted inside the rect the page reported; clicks pass through to the page. The canvas fills the
 *  page's `[data-preview-layer]` when it has one (the page's UI stands over it), else it stands over the rect above everything.
 *  Its pixels are the frame's and CSS fits them: setting a canvas's size clears it, so a resize that set it would blank her until
 *  the next frame. */
function installPreview(): void {
  let canvas: HTMLCanvasElement | null = null;
  ipcRenderer.on(PREVIEW_PLACE, (_e, r: { x: number; y: number; w: number; h: number }) => {
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.id = 'agentic-complex-preview';
    }
    const layer = document.querySelector('[data-preview-layer]');
    if (canvas.parentElement !== (layer ?? document.documentElement)) (layer ?? document.documentElement).appendChild(canvas);
    canvas.style.cssText = (layer
      ? 'position:absolute;inset:0;width:100%;height:100%;'
      : `position:fixed;z-index:2147483647;left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px;`)
      + 'pointer-events:none;background:transparent;object-fit:contain';
  });
  // Discard the backing store and any detached preview layer when the page leaves the preview.
  ipcRenderer.on(PREVIEW_HIDE, () => {
    if (!canvas) return;
    canvas.width = 0;
    canvas.remove();
    canvas = null;
  });
  // A load that builds anew: the old frame must not stand over the page's loading bar; the next frame draws again.
  ipcRenderer.on(PREVIEW_CLEAR, () => {
    if (canvas) canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
  });
  sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture: texture }) => {
    try {
      const context = canvas?.getContext('2d');
      if (!canvas || !context) return;
      const frame = texture.getVideoFrame();
      try {
        const w = frame.displayWidth, h = frame.displayHeight;
        if (canvas.width !== w || canvas.height !== h) Object.assign(canvas, { width: w, height: h });
        else context.clearRect(0, 0, w, h);
        context.drawImage(frame, 0, 0, w, h);
      } finally {
        frame.close();
      }
    } finally {
      texture.release();
    }
  });
}

/** Additional-argument prefix carrying a base64url JSON `Boot` or compact `BridgeBootSpec` to skip `sendSync(BRIDGE_BOOT)`. */
export const BRIDGE_BOOT_ARG = '--ac-bridge-boot=';

/** Compact boot parameters delivered via `webPreferences.additionalArguments`; the preload expands `ops` and `kinds` locally. */
export interface BridgeBootSpec {
  surface: Surface;
  platform?: ShellPlatform;
  helperOps?: readonly string[] | null;
  avatarCapabilities?: readonly string[] | null;
  avatarHost?: boolean;
  language?: UiLanguage;
}

const SURFACES = new Set<string>(['main', 'stack', 'onboarding']);
const PLATFORMS = new Set<string>(['mac', 'windows']);

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(encoded: string): string {
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(encoded.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** Encodes a `Boot` or compact `BridgeBootSpec` into a `webPreferences.additionalArguments` entry. */
export function encodeBridgeBoot(payload: Boot | BridgeBootSpec): string {
  return `${BRIDGE_BOOT_ARG}${toBase64Url(JSON.stringify(payload))}`;
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Reads and validates a boot payload from `argv`, expanding a compact `BridgeBootSpec` locally; null if absent or invalid. */
export function readBridgeBoot(argv: readonly string[]): Boot | null {
  let raw: string | null = null;
  for (let i = argv.length - 1; i >= 0; i -= 1) {
    const arg = argv[i];
    if (typeof arg === 'string' && arg.startsWith(BRIDGE_BOOT_ARG)) {
      raw = arg.slice(BRIDGE_BOOT_ARG.length);
      break;
    }
  }
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.startsWith('{') ? raw : fromBase64Url(raw));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.surface !== 'string' || !SURFACES.has(obj.surface)) return null;
  const surface = obj.surface as Surface;
  if ('ops' in obj || 'kinds' in obj || 'capabilities' in obj) {
    const kinds = obj.kinds as Record<string, unknown> | undefined;
    const caps = obj.capabilities as Record<string, unknown> | undefined;
    if (typeof obj.platform !== 'string' || !PLATFORMS.has(obj.platform)) return null;
    if (!caps || typeof caps !== 'object' || Array.isArray(caps) || !Object.values(caps).every((v) => typeof v === 'boolean')) return null;
    if (!isStringArray(obj.ops)) return null;
    if (!kinds || typeof kinds !== 'object' || !isStringArray(kinds.watch) || !isStringArray(kinds.sync) || !isStringArray(kinds.stream)) return null;
    if (typeof obj.language !== 'string' || !(obj.language in HTML_LANG)) return null;
    return {
      surface,
      platform: obj.platform as ShellPlatform,
      capabilities: caps as Record<string, boolean>,
      ops: obj.ops,
      kinds: { watch: kinds.watch, sync: kinds.sync, stream: kinds.stream },
      language: obj.language as UiLanguage,
    };
  }
  const platform = obj.platform === undefined ? 'mac' : obj.platform;
  if (typeof platform !== 'string' || !PLATFORMS.has(platform)) return null;
  const helperOps = obj.helperOps === undefined ? null : obj.helperOps;
  if (helperOps !== null && !isStringArray(helperOps)) return null;
  const avatarCapabilities = obj.avatarCapabilities === undefined ? [] : obj.avatarCapabilities;
  if (avatarCapabilities !== null && !isStringArray(avatarCapabilities)) return null;
  const avatarHost = obj.avatarHost === undefined ? false : obj.avatarHost;
  if (typeof avatarHost !== 'boolean') return null;
  const language = obj.language === undefined ? 'zh-Hans' : obj.language;
  if (typeof language !== 'string' || !(language in HTML_LANG)) return null;
  return buildBoot(surface, platform as ShellPlatform, helperOps, avatarCapabilities, avatarHost, language as UiLanguage);
}

/** Resolves the preload's `Boot`: skips isolated roles, prefers `additionalArguments`, and falls back to `sendSync`. */
export function resolveBoot(argv: readonly string[], readSync: () => Boot | null): Boot | null {
  if (argv.includes(MEDIA_ROLE) || argv.includes(PANEL_ROLE)) return null;
  return readBridgeBoot(argv) ?? readSync();
}

const media = process.argv.includes(MEDIA_ROLE);
if (media) installCapture();
const panel = process.argv.includes(PANEL_ROLE);
if (panel) installCollaboration();
const boot = resolveBoot(process.argv, () => ipcRenderer.sendSync(BRIDGE_BOOT) as Boot | null);
if (boot) {
  contextBridge.executeInMainWorld({
    func: installBridge,
    args: [
      boot,
      (op: string, args: unknown[]) => ipcRenderer.invoke(BRIDGE_INVOKE, { op, args }) as Promise<Reply>,
      (push: Push) => { ipcRenderer.on(BRIDGE_PUSH, (_e, id, stream, kind, payload) => push(id, stream, kind, payload)); },
      boot.surface === 'main' ? {
        // getPathForFile gives '' for a File the page built itself, so only real drops reach main.
        adopt: (files: File[]) => {
          const batch = Array.prototype.slice.call(files, 0, MAX_SCOPE_FILES) as File[];
          return ipcRenderer.invoke(FILES_ADOPT, batch.map(f => webUtils.getPathForFile(f)));
        },
        release: (handle: string) => ipcRenderer.invoke(FILES_RELEASE, handle),
        paste: (items: unknown[]) => ipcRenderer.invoke(FILES_PASTE, pastedImages(items)),
      } : undefined,
    ],
  });
  if (boot.surface === 'main') installPreview();
  // 外观: the main and guide windows' root attributes (common/appearance.ts applyPage), sent at each dom-ready and save.
  if (boot.surface === 'main' || boot.surface === 'onboarding') {
    ipcRenderer.on(APPEARANCE_CHANNEL, (_e, page: PageAppearance) => applyPage(document.documentElement, page));
  }
  // The page's i18n watches `<html lang>` (web/src/i18n.ts) and switches to it.
  ipcRenderer.on(LANGUAGE_CHANNEL, (_e, language: UiLanguage) => { document.documentElement.lang = HTML_LANG[language]; });
}
