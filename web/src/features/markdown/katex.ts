import katex, { type KatexOptions } from 'katex';
import 'katex/dist/katex.min.css';

interface Drawing {
  classes?: string[];
  attributes?: Record<string, string>;
  children?: Drawing[];
  toNode: () => Node;
}
/** What `katex.render` draws before it makes the nodes; the types leave it out. */
const { __renderToDomTree: drawing } = katex as unknown as { __renderToDomTree: (tex: string, options: KatexOptions) => Drawing };

/** The CSP refuses the `style` attributes KaTeX writes, such as an arrow's width; a style set on the node passes. */
function restyle(of: Drawing) {
  const { attributes } = of;
  if (attributes?.style) {
    attributes['data-style'] = attributes.style;
    delete attributes.style;
  }
  of.children?.forEach(restyle);
}

/** Characters of the longest formula it draws. */
const LONGEST = 4000;
/** em: a part of an inline formula this wide may be wider than its line. A character of LaTeX draws at most about 1 em. */
const WIDE = 14;

/** Draws `tex` into `into`; what cannot be drawn is its `source`. */
export function draw(into: HTMLElement, tex: string, display: boolean, source: string) {
  try {
    typeset(into, tex, display);
  } catch {
    // KaTeX throws more than its own ParseError: a plain Error for an argument of the wrong kind, a RangeError for braces thousands deep.
    into.textContent = source;
  }
}

function typeset(into: HTMLElement, tex: string, display: boolean) {
  if (tex.length > LONGEST) throw new RangeError('too long');
  // errorColor: an unknown command shows as its name, in the text's colour.
  const made = drawing(tex, { displayMode: display, throwOnError: false, errorColor: 'currentColor', strict: false, trust: false, maxSize: 20, maxExpand: 1000 });
  if (made.classes?.includes('katex-error')) throw new Error('wrong');
  restyle(made);
  into.replaceChildren(made.toNode());
  for (const e of into.querySelectorAll<HTMLElement | SVGElement>('[data-style]')) {
    e.style.cssText = e.dataset.style!;
    delete e.dataset.style;
  }
  if (display || tex.length < WIDE) return;
  for (const part of into.querySelectorAll<HTMLElement>('.katex-base')) {
    if (part.offsetWidth < WIDE * parseFloat(getComputedStyle(part).fontSize)) continue;
    // A box that scrolls stands on its lower edge: put it back on the line.
    part.style.verticalAlign = part.querySelector<HTMLElement>('.katex-strut')!.style.verticalAlign;
    part.dataset.wide = '';
  }
}

// A copied formula is its LaTeX.
document.addEventListener('copy', (e) => {
  const selection = getSelection();
  if (!selection || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  const common = range.commonAncestorContainer;
  const within = (common instanceof Element ? common : common.parentElement)?.closest<HTMLElement>('[data-formula]');
  const box = document.createElement('div');
  box.append(within ? within.cloneNode() : range.cloneContents());
  // What cannot be selected is not copied.
  const own = box.querySelectorAll('[data-selectable]');
  if (own.length > 0) box.replaceChildren(...own);
  const formulas = box.querySelectorAll<HTMLElement>('[data-formula]');
  if (formulas.length === 0) return;
  for (const formula of formulas) formula.textContent = formula.dataset.formula!;
  // In the page, so that innerText parts its lines as the page does.
  Object.assign(box.style, { position: 'fixed', left: '-9999px', whiteSpace: 'pre-wrap' });
  document.body.append(box);
  e.clipboardData!.setData('text/plain', box.innerText);
  box.remove();
  e.preventDefault();
});
