// The words of `desktop.dictate` in the input box whose microphone took them.

/** Between two words of a script that writes spaces. */
const gap = (before: string, after: string) => (/[\p{Script=Latin}\p{N}.,!?;:]$/u.test(before) && /^[\p{Script=Latin}\p{N}]/u.test(after) ? ' ' : '');

/** `said` after `text`, for a box no longer on screen. */
export const append = (text: string, said: string) => text + gap(text, said) + said;

/** Types `said` at the cursor of `field`, over what is selected, and leaves the cursor after it. */
export function typeInto(field: HTMLTextAreaElement, said: string) {
  const before = field.value.slice(0, field.selectionStart), after = field.value.slice(field.selectionEnd);
  field.setRangeText(gap(before, said) + said + gap(said, after), field.selectionStart, field.selectionEnd, 'end');
  field.dispatchEvent(new Event('input', { bubbles: true }));
  field.focus();
}
