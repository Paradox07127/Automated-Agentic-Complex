/** Whether a control is off: Btn says so with aria-disabled, native controls with the disabled attribute. */
export const isDisabled = (el: Element) => el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled');

/** Why a control is off, as its own tip or the title over it says it. */
export const whyOff = (el: Element) => document.getElementById(el.getAttribute('aria-describedby') ?? '')?.textContent || el.closest('[title]')?.getAttribute('title');
