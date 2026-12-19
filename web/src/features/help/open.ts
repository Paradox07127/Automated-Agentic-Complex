/** Window event that opens the help panel on 本页. */
export const OPEN_HELP = 'endfield:help-open';

export const openHelp = (): void => void window.dispatchEvent(new Event(OPEN_HELP));
