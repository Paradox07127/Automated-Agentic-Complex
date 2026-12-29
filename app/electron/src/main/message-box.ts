// The app's message boxes that belong to no window.
import type { MessageBoxOptions } from 'electron';

/** `showAlert` of the macOS addon (native/mac/preview.m): `json` is a Box, `onAnswer` gets the index of the button pressed. */
export interface AlertAddon { showAlert(json: string, onAnswer: (button: number) => void): void }
export type Box = Pick<MessageBoxOptions, 'type' | 'message' | 'detail'> & { buttons: string[]; defaultId: number; cancelId: number };

/** Shows a box and answers the index of the button pressed; `cancelId` at once while a box with the same message is still open.
 *  On macOS Electron's own box holds the main process until its answer when it has no window: `addon` shows it there instead. */
export function messageBoxes(addon: AlertAddon | null, electron: (options: MessageBoxOptions) => Promise<{ response: number }>) {
  const open = new Set<string>();
  return async (box: Box): Promise<number> => {
    if (open.has(box.message)) return box.cancelId;
    open.add(box.message);
    try {
      if (addon) return await new Promise((answer) => addon.showAlert(JSON.stringify(box), answer));
      return (await electron({ ...box, noLink: true })).response;
    } finally {
      open.delete(box.message);
    }
  };
}
