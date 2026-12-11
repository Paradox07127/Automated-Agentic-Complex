import { afterEach } from 'vitest';

// A button that says it is off only with aria-disabled (Btn, Switch, RadioDot, menu items, IconBtn with a reason, palette
// rows) reads `.disabled` false, so a test waiting on or asserting `.disabled` passes while it is off. A test file's read
// fails the test (jsdom's own focus checks read it too); tests use isDisabled from ./dom. The failure is kept until the
// test ends because waitFor swallows a throw and retries. Node-environment files have no DOM.
let misread: string | null = null;
if (typeof HTMLButtonElement !== 'undefined') {
  const disabled = Object.getOwnPropertyDescriptor(HTMLButtonElement.prototype, 'disabled')!;
  Object.defineProperty(HTMLButtonElement.prototype, 'disabled', {
    ...disabled,
    get(this: HTMLButtonElement) {
      const native = disabled.get!.call(this) as boolean;
      const stack = new Error().stack ?? '';
      if (!native && this.getAttribute('aria-disabled') === 'true' && /\.test\.tsx?:/.test(stack)) {
        misread ??= `.disabled read on a button that is off through aria-disabled; read it with isDisabled(el) from tests/unit/dom.ts\n${stack}`;
        throw new Error(misread);
      }
      return native;
    },
  });
}

afterEach(() => {
  const found = misread;
  misread = null;
  if (found) throw new Error(found);
});
