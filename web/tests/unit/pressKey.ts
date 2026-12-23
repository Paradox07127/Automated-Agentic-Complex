import { fireEvent } from '@testing-library/react';

/** A key on a button as the browser does it: it clicks unless the keydown was taken. `repeat`: the key is held. */
export function pressKey(button: HTMLElement, key: string, repeat = false) {
  if (fireEvent.keyDown(button, { key, repeat }) && fireEvent.keyUp(button, { key })) fireEvent.click(button);
}
