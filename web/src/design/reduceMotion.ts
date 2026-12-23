import { isStill } from '../ui/still';

/** `<body data-reduce-motion>` while the system asks for less motion, or for a screenshot (`still=1`); the shell sets it on `<html>` for the switch 减少动效. CSS and `fxCalm` read either. */
export function followReducedMotion() {
  const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
  const set = () => document.body.toggleAttribute('data-reduce-motion', mq.matches || isStill());
  set();
  mq.addEventListener('change', set);
}
