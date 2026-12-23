// The Electron IPC channels between the main process and the preload (src/preload/index.ts).

/** `window.agenticComplex`: the page's `Boot` (sync), its op calls, and the main process's stream pushes. */
export const BRIDGE_BOOT = 'bridge:boot';
export const BRIDGE_INVOKE = 'bridge:invoke';
export const BRIDGE_PUSH = 'bridge:push';

/** Dropped and pasted files of the main window's page (src/main/ops/adopt.ts). */
export const FILES_ADOPT = 'files:adopt';
export const FILES_RELEASE = 'files:release';
export const FILES_PASTE = 'files:paste';

/** The character page's live preview canvas (src/main/preview/window.ts). */
export const PREVIEW_PLACE = 'preview:place';
export const PREVIEW_HIDE = 'preview:hide';
export const PREVIEW_CLEAR = 'preview:clear';

/** A page's root attributes (common/appearance.ts `PageAppearance`), sent at each dom-ready and save. */
export const APPEARANCE_CHANNEL = 'appearance';
/** main → every page's preload: the display language changed (a UiLanguage); the preload sets `<html lang>`. */
export const LANGUAGE_CHANNEL = 'language';
