// The microphone key inside an input box, and the words of `desktop.dictate` in that box.
import { useEffect, useRef, useState, type HTMLAttributes } from 'react';
import type { PressPhase } from '../../../protocol/ui-bridge/desktop.mts';
import { getBridge } from '../bridge';

/** Between two words of a script that writes spaces. */
const gap = (before: string, after: string) => (/[\p{Script=Latin}\p{N}.,!?;:]$/u.test(before) && /^[\p{Script=Latin}\p{N}]/u.test(after) ? ' ' : '');

/** What a microphone key shows: `held` down, or `on` until the words are there. */
export type MicState = 'held' | 'on' | null;

export async function noMicrophone(media: MediaDevices): Promise<boolean> {
  return !(await media.enumerateDevices()).some((d) => d.kind === 'audioinput');
}

/** The microphone key of an input box: `keys` go on the element around its button and tell the shell each press and release.
 *  `heard` gets the words, `failed` why there are none; `end` ends the take. */
export function useDictation(heard: (said: string) => void, failed: (e: unknown, noMic: boolean) => void) {
  const [state, setState] = useState<MicState>(null);
  const live = useRef(false);
  const held = useRef(false);
  const tell = (phase: PressPhase) => getBridge().desktop.dictate(phase);
  const down = () => {
    if (held.current) return;
    held.current = true;
    if (live.current) return void tell('down');
    live.current = true;
    setState('held');
    void tell('down').then((said) => said && heard(said)).catch(async (e) => {
      // Only a failed take needs a device list. If Windows won't share it, show the original error.
      const media = navigator.mediaDevices;
      failed(e, media ? await noMicrophone(media).catch(() => false) : false);
    }).finally(() => {
      live.current = false;
      setState(null);
    });
  };
  const release = (phase: 'up' | 'end') => {
    if (!held.current) return;
    held.current = false;
    setState((s) => s && 'on');
    void tell(phase);
  };
  const up = () => release('up');
  const cut = () => release('end');
  const end = () => void (live.current && tell('end'));
  useEffect(() => {
    // Space may be let go after focus left the key.
    const key = (e: KeyboardEvent) => e.key === ' ' && up();
    window.addEventListener('blur', cut);
    window.addEventListener('keyup', key);
    return () => {
      window.removeEventListener('blur', cut);
      window.removeEventListener('keyup', key);
      end();
    };
  }, []);
  const keys: HTMLAttributes<HTMLElement> = {
    onPointerDown: (e) => {
      if (e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      down();
    },
    onPointerUp: up,
    onPointerCancel: cut,
    onLostPointerCapture: cut,
    onBlur: cut,
    onKeyDown: (e) => {
      if (e.key !== ' ') return;
      e.preventDefault();
      if (!e.repeat) down();
    },
    onKeyUp: (e) => e.key === ' ' && e.preventDefault(),
    // Enter, or a screen reader: a pointer's click was told at its press.
    onClick: (e) => {
      if (e.detail) return;
      down();
      up();
    },
  };
  return { state, keys, live, end };
}

/** `said` after `text`, for a box no longer on screen. */
export const append = (text: string, said: string) => text + gap(text, said) + said;

/** Types `said` at the cursor of `field`, over what is selected, and leaves the cursor after it. */
export function typeInto(field: HTMLTextAreaElement, said: string) {
  const before = field.value.slice(0, field.selectionStart), after = field.value.slice(field.selectionEnd);
  field.setRangeText(gap(before, said) + said + gap(said, after), field.selectionStart, field.selectionEnd, 'end');
  field.dispatchEvent(new Event('input', { bubbles: true }));
  field.focus();
}
