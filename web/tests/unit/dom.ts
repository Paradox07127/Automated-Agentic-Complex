/** Whether a control is off: Btn says so with aria-disabled, native controls with the disabled attribute. */
export const isDisabled = (el: Element) => el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled');
