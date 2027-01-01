// Defines `window.agenticComplex` in the page's world before its scripts run; every op goes to the main process. In the main
// window it also draws the character page's live preview (src/main/preview/window.ts).
import { contextBridge, ipcRenderer, sharedTexture, webUtils } from 'electron';
import { installCollaboration } from './collaboration.ts';
import { MEDIA_ROLE, PANEL_ROLE } from '../common/capture.ts';
import { installCapture } from './capture.ts';
import type { UiLanguage } from '../../../../protocol/i18n/language.mts';
import { MAX_SCOPE_FILES, PREVIEW_LAYER } from '../../../../protocol/ui-bridge/shell.mts';
import { pastedImages } from '../common/adoption.ts';
import { applyPage, type PageAppearance } from '../common/appearance.ts';
import type { Boot, Reply } from '../common/bridge.ts';
import {
  APPEARANCE_CHANNEL, BRIDGE_BOOT, LANGUAGE_CHANNEL, BRIDGE_INVOKE, BRIDGE_PUSH, FILES_ADOPT, FILES_PASTE, FILES_RELEASE, PREVIEW_CLEAR, PREVIEW_HIDE,
  PREVIEW_PLACE,
} from '../common/channels.ts';
import type { PushTarget } from '../common/page.ts';
import { installBridge } from '../common/shim.ts';

/** Frames from the main process, fitted inside the page's `[data-preview-layer]`; clicks pass through to the page.
 *  Its pixels are the frame's and CSS fits them: setting a canvas's size clears it, so a resize that set it would blank her until
 *  the next frame. */
function installPreview(): void {
  let canvas: HTMLCanvasElement | null = null;
  ipcRenderer.on(PREVIEW_PLACE, () => {
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.id = 'agentic-complex-preview';
      canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;background:transparent;object-fit:contain';
    }
    const layer = document.querySelector(PREVIEW_LAYER);
    if (canvas.parentElement !== layer) layer?.appendChild(canvas);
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

/** The paths of the page's dropped Files, which getPathForFile gives only for a real drop, never a path the page wrote itself. */
const droppedPaths = (files: unknown) => (Array.isArray(files) ? (files as File[]).map((f) => webUtils.getPathForFile(f)) : null);
/** The op's arguments as they go to main, which gets the paths of dropped Files. */
const sentArgs = (op: string, args: unknown[]) => (op === 'character.import' ? [args[0], droppedPaths(args[1])]
  : op === 'desktop.drop' ? [droppedPaths(args[0]), args[1]] : args);

const media = process.argv.includes(MEDIA_ROLE);
if (media) installCapture();
const panel = process.argv.includes(PANEL_ROLE);
if (panel) installCollaboration();
// The title page has no boot but moves too.
if (!media && !panel) ipcRenderer.on(APPEARANCE_CHANNEL, (_e, page: PageAppearance) => applyPage(document.documentElement, page));
const boot = media || panel ? null : ipcRenderer.sendSync(BRIDGE_BOOT) as Boot | null;
if (boot) {
  let language = boot.language;
  ipcRenderer.on(LANGUAGE_CHANNEL, (_e, next: UiLanguage) => { language = next; });
  contextBridge.executeInMainWorld({
    func: installBridge,
    args: [
      boot,
      (op: string, args: unknown[]) => ipcRenderer.invoke(BRIDGE_INVOKE, { op, args: sentArgs(op, args) }) as Promise<Reply>,
      (push: PushTarget) => { ipcRenderer.on(BRIDGE_PUSH, (_e, id, stream, kind, payload) => push(id, stream, kind, payload)); },
      (cb: (language: UiLanguage) => void) => {
        cb(language);
        ipcRenderer.on(LANGUAGE_CHANNEL, (_e, next: UiLanguage) => cb(next));
      },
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
}
