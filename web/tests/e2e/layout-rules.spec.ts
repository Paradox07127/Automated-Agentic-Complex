import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { settle } from './shots.ts';

// Geometry of rows and keys on every page, against the size rules in RULES. Runs only with EF_LAYOUT_OUT=<dir> (writes every
// measure and fault to <dir>/layout.json) or EF_LAYOUT_STRICT=1 (each rule's fault count must be 0).
//
// How a row is found:
//  - shared rows by their own mark: [data-stub] in SHARED_ROWS, and each child of [data-stub="KV"] / [data-stub="SideKV"];
//  - a page's own row by its CSS module class (the build names it `_<local>_<hash>_<line>`): a local name with a word in ROW_WORDS
//    (camelCase split, so `kvRow` counts and `inline` does not), laid out sideways (flex row, or grid with two or more
//    columns), holding a control and a label outside it, and holding no shared row.
// A control is CONTROLS below, outermost only; the label is the row's first drawn text outside its controls and not laid over one.
// Text is what is drawn, aria-hidden or not, ::before/::after content included.
// A row is compact when the row, or the shared part whose own CSS module draws it, carries its compact variant.
// A key's text is centred by its ink: CJK characters by their glyphs, Latin letters and
// digits from the cap top to the baseline; other marks by their glyphs only in a text that has neither.
// Text cut with an ellipsis is measured to the end of the ellipsis, not to the end of its whole line.
// A key with no text of its own laid over a row or tile is measured with the text it covers.
// A key that paints nothing on its own box is measured against the largest painted box inside it that holds all its text
// (a round portrait in a wider cell): that box is the key as drawn.
// On a canvas board every length is divided by the board's zoom: the rules hold at zoom 1.
// What a rule is not applied to is EXCEPTIONS, each picked by a measured property; layout.json lists each entry with the faults
// it excused.

/** The size rules; the row gap is the --ef-row-pad-y token. */
const RULES = {
  /** px a control in a row keeps above and below it, in a normal and in a compact row. */
  rowControlGap: { row: 8, compact: 6 },
  /** px by which a one-line key's text ink may sit off its vertical middle (the middle of its drawn ground). */
  buttonTextCentered: 1,
  /** px between a one-line key's text and its left and right edges: keys lower than 32, the 28-31 band included, and
   *  keys 32 and up (keys without text are exempt); height and edges are those of its drawn ground. */
  buttonTextPad: { low: 10, tall: 12 },
  /** px from every text of a card, a key whose text stands on two or more lines or that draws a picture with its text,
   *  to the card's edges: ink above and below, the visible text box at the sides. */
  cardTextPad: 8,
  /** Smallest clickable width and height, px: what the pointer hits, a pseudo-element grown past the drawn box included. */
  hitArea: 24,
  /** px a control in a row may reach past the row's box. */
  noClip: 0.5,
} as const;
type Rule = keyof typeof RULES;

/** Measured properties that keep a rule from a key. */
type Property = 'coversRow' | 'oneGlyph' | 'card' | 'axisMark' | 'edgeOn';
/** `part` says which keys the property picks, in words. */
type Exception = { part: string; rule: Rule; reason: string; property: Property };
/** Height from which a key needs the tall text padding. */
const TALL_KEY = 32;
/** px between the points a hit area is probed at. */
const HIT_STEP = 0.25;

const EXCEPTIONS: Exception[] = [
  // Rules that measure a key another way.
  { part: 'a card: a key whose text stands on two or more lines, or that draws a picture over or under its text', property: 'card', rule: 'buttonTextCentered', reason: 'a title over more lines, or a name under or over a picture, is not a one-line key; it is held to cardTextPad instead' },
  { part: 'a card: a key whose text stands on two or more lines, or that draws a picture over or under its text', property: 'card', rule: 'buttonTextPad', reason: 'a title over more lines, or a name under or over a picture, is not a one-line key; it is held to cardTextPad instead' },
  { part: 'a data mark on a time axis (a key its track places at a % of its width) with a mark nearer than 24 px along the axis', property: 'axisMark', rule: 'hitArea', reason: 'the mark stands at its time: along the axis its hit area reaches half-way to each near mark, across it is still 24' },
  // The rule cannot apply by its own words.
  { part: 'a key that covers its row (full height, the row\'s only control, no text of the row off the key)', property: 'coversRow', rule: 'rowControlGap', reason: 'the row is itself one key: no control stands inside a row' },
  { part: 'a key whose only text is one character hidden from screen readers (an icon drawn as a glyph: i, +, ↩)', property: 'oneGlyph', rule: 'buttonTextPad', reason: 'no label to pad; the glyph is still held to the centre' },
  { part: 'a face of a 3D part turned edge-on: its own box at least 24 each way, turned by a 3D transform in a preserve-3d parent until it is drawn less than 4 px across', property: 'edgeOn', rule: 'hitArea', reason: 'seen edge-on it is a sliver, not a target; turned toward the screen it is measured at the size it is drawn' },
];
/** px across below which a turned face is seen edge-on. */
const EDGE_ON = 4;

const SHARED_ROWS = ['SRow', 'Row', 'OptionRow', 'ClipRow', 'DarkRow', 'DeviceRow', 'DocRow', 'ExpandRow', 'MailRow', 'PalRow', 'ParamRow', 'PhraseRow'];
const ROW_WORDS = ['row', 'rows', 'line', 'item', 'trow', 'srow', 'crow'];
const CONTROLS =
  'button, select, input:not([type="hidden"]), textarea, a[href], [role="button"], [role="switch"], [role="slider"], [role="combobox"], [role="checkbox"], [role="radio"], [role="spinbutton"], [role="tab"], [role="option"], [role="menuitem"]';

/** Main window routes (`main.html#/…`); the settings groups are SETTING_GROUPS of src/domain/pageTabs.ts. */
const MAIN = [
  'home?plugins=all',
  ...['overview', 'manage', 'motion', 'look', 'import', 'voice', 'persona'].map((p) => `character?pane=${p}`),
  'character?pane=mmd',
  'character?pane=chain',
  'chat?plugins=all',
  'memory?plugins=all',
  'overview?plugins=all',
  'tasks?plugins=all',
  'features?plugins=all',
  ...['general', 'behavior', 'render', 'perm', 'kernel', 'privacy', 'keys', 'about'].map((g) => `settings?plugins=all&group=${g}`),
  'inbox',
  'diag?plugins=all&source=dev',
  'diag?plugins=all&source=dev&tab=turns',
  'diag?plugins=all&source=dev&tab=lanes',
  'onboarding',
];

/** Desktop overlays (`stack.html#/…`) with the fake data the other specs open them with. */
const STACK = ['/bubble?demo=confirm', '/bubble?mode=input', '/chip?demo=chip-run&dock=closed', '/dock', '/cmd?mode=ring', '/console', '/cards?demo=turn'];

const VIEWPORTS = [
  [900, 600],
  [1385, 770],
] as const;
const LANGS = ['zh-Hans', 'en', 'ja'];
const THEMES = ['dark', 'light'];

type Ctl = { name: string; stub: string | null; h: number; w: number; top: number; bottom: number; left: number; right: number };
type RowM = { name: string; kind: string; compact: boolean; h: number; w: number; padTop: number; padBottom: number; labelLeft: number | null; ctlRight: number | null; controls: Ctl[] };
type Box = { top: number; bottom: number; left: number; right: number };
/** `text` is the visible line boxes of the key's text and `ink` its ink, both as distances in from the key's edges; on a canvas
 *  board every length is divided by `zoom`. */
type BtnM = {
  name: string;
  stub: string | null;
  h: number;
  w: number;
  zoom?: number;
  /** The painted box inside the key that `text` and `ink` are measured against, when the key paints nothing on its own box. */
  ground?: { part: string; h: number; w: number };
  text: Box | null;
  /** The text is one character hidden from screen readers: an icon drawn as a glyph. */
  glyph: boolean;
  /** Lines its text stands on, and whether it draws a picture over or under its text, both in the key's own untransformed frame:
   *  with 2 lines or a picture it is a card. */
  lines: number;
  picture: boolean;
  ink: { top: number; bottom: number } | null;
  centered: boolean | null;
};
/** `axis`, for a data mark on a time axis: how far its hit area reaches from its middle toward each end of the axis, and how far
 *  the nearest mark of its track is on that side (null: none). `edgeOn`, for a face of a 3D part drawn less than EDGE_ON px
 *  across: its own untransformed size. */
type Hit = { name: string; w: number; h: number; axis?: { reach: [number, number]; next: [number | null, number | null] }; edgeOn?: { w: number; h: number } };
type Measured = { rows: RowM[]; buttons: BtnM[]; hits: Hit[]; clickable: number };
type Violation = { rule: Rule; where: string; measured: string; need: string };
type Excused = Violation & { by: number };
type PageReport = { route: string; viewport: string; lang: string; theme: string; rows: RowM[]; buttons: BtnM[]; clickable: number; violations: Violation[]; excused: Excused[]; textless: string[] };

/** Runs in the page: rows, keys and undersized click targets. */
function measure(arg: { shared: string[]; words: string[]; controls: string; hitMin: number; step: number; edgeOn: number }): Measured {
  const r1 = (n: number) => Math.round(n * 10) / 10;
  const drawn = (e: Element) => {
    if (!e.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const b = e.getBoundingClientRect();
    return b.width > 2 && b.height > 2;
  };
  const shown = (e: Element) => drawn(e) && !e.closest('[aria-hidden="true"]');
  const clip = (s: string | null | undefined, n = 28) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const locals = (e: Element) => [...e.classList].map((c) => /^_(.+)_[a-z0-9]{5}_\d+$/.exec(c)?.[1]).filter((c): c is string => !!c);
  const words = (local: string) => local.split(/(?=[A-Z])|[-_]/).map((w) => w.toLowerCase());
  const stubOf = (e: Element) => (e as HTMLElement).dataset.stub ?? null;
  const partOf = (e: Element) => {
    const stub = e.closest('[data-stub]');
    const own = stub && (stub === e || stub.contains(e)) ? `[${stubOf(stub)}]` : '';
    const loc = locals(e)[0];
    return `${e.tagName.toLowerCase()}${own}${loc ? `.${loc}` : ''}`;
  };
  const say = (e: Element) => `${partOf(e)} "${clip(e.getAttribute('aria-label') ?? e.textContent)}"`;
  const pen = document.createElement('canvas').getContext('2d')!;
  const HAN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;
  const BODY = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Nd}]/u;
  /** Ink of `s` in `p`'s font above and below the baseline, and the font's ascent and descent that its text box is made of. */
  const inkOf = (s: string, p: Element) => {
    const cs = getComputedStyle(p);
    pen.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const font = pen.measureText(s);
    const chars = [...s];
    const han = chars.filter((c) => HAN.test(c)).join('');
    let up = -Infinity;
    let down = -Infinity;
    if (han) {
      const m = pen.measureText(han);
      up = m.actualBoundingBoxAscent;
      down = m.actualBoundingBoxDescent;
    }
    if (chars.some((c) => BODY.test(c))) {
      up = Math.max(up, pen.measureText('H').actualBoundingBoxAscent);
      down = Math.max(down, 0);
    }
    if (up === -Infinity) {
      const m = pen.measureText(s.trim());
      up = m.actualBoundingBoxAscent;
      down = m.actualBoundingBoxDescent;
    }
    return { up, down, ascent: font.fontBoundingBoxAscent, descent: font.fontBoundingBoxDescent };
  };
  /** Runs `read` with the text of every ::before/::after inside `e` (a Switch label, an avatar initial) made a span styled as
   *  that pseudo-element, so a text walker finds it where it is drawn; the pseudo-elements are back as they were afterwards. */
  const hide = document.createElement('style');
  hide.textContent = '[data-ef-pseudo~="before"]::before, [data-ef-pseudo~="after"]::after { content: none !important; }';
  const withPseudo = <T,>(e: Element, read: () => T): T => {
    const made: { t: Element; at: 'before' | 'after'; span: HTMLElement }[] = [];
    for (const t of [e, ...e.querySelectorAll('*')]) {
      if (t.closest('svg')) continue;
      for (const at of ['before', 'after'] as const) {
        const cs = getComputedStyle(t, `::${at}`);
        if (cs.display === 'none') continue;
        const text = [...cs.content.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]!.replace(/\\(.)/g, '$1')).join('');
        if (!text.trim()) continue;
        const span = document.createElement('span');
        for (const prop of cs) span.style.setProperty(prop, cs.getPropertyValue(prop));
        span.style.setProperty('content', 'normal');
        span.textContent = text;
        made.push({ t, at, span });
      }
    }
    if (!made.length) return read();
    document.head.append(hide);
    for (const { t, at, span } of made) {
      t.setAttribute('data-ef-pseudo', `${t.getAttribute('data-ef-pseudo') ?? ''} ${at}`.trim());
      if (at === 'before') t.prepend(span);
      else t.append(span);
    }
    try {
      return read();
    } finally {
      for (const { t, span } of made) {
        span.remove();
        t.removeAttribute('data-ef-pseudo');
      }
      hide.remove();
    }
  };
  const contentBox = (a: Element) => {
    const b = a.getBoundingClientRect();
    const cs = getComputedStyle(a);
    const px = (s: string) => parseFloat(s) || 0;
    return {
      top: b.top + px(cs.borderTopWidth) + px(cs.paddingTop),
      bottom: b.bottom - px(cs.borderBottomWidth) - px(cs.paddingBottom),
      left: b.left + px(cs.borderLeftWidth) + px(cs.paddingLeft),
      right: b.right - px(cs.borderRightWidth) - px(cs.paddingRight),
    };
  };
  /** The line boxes of text node `n` as drawn: in a box from `n`'s parent up to `stop` that cuts its text with an ellipsis, a line
   *  that runs past the box ends where the ellipsis ends (the browser gives the cut line as a second box: the characters left
   *  before the ellipsis), or at the box's edge when there is no such box; a box that clamps its lines drops the lines past its
   *  bottom. */
  const visibleRects = (n: Text, stop: Element) => {
    const range = document.createRange();
    range.selectNodeContents(n);
    let rects = [...range.getClientRects()].filter((b) => b.width > 0 && b.height > 0);
    for (let a: Element | null = n.parentElement; a && rects.length; a = a === stop ? null : a.parentElement) {
      const cs = getComputedStyle(a);
      const cut = cs.textOverflow === 'ellipsis' && cs.overflowX !== 'visible';
      const clamp = cs.getPropertyValue('-webkit-line-clamp') !== 'none' && cs.overflowY !== 'visible';
      if (!cut && !clamp) continue;
      const c = contentBox(a);
      if (clamp) rects = rects.filter((b) => b.top + b.height / 2 <= c.bottom);
      const long = rects.filter((b) => b.right > c.right + 0.5);
      if (!cut || !long.length) continue;
      // The ellipsis is drawn in the cutting box's font, falling back as its text does.
      const probe = document.createElement('span');
      probe.style.all = 'unset';
      probe.textContent = '…';
      a.append(probe);
      const dots = probe.getBoundingClientRect().width;
      probe.remove();
      const kept = rects.filter((b) => !long.includes(b) && b.left < c.right);
      rects = [
        ...kept.filter((b) => !long.some((l) => Math.abs(l.top - b.top) < 0.5 && Math.abs(l.left - b.left) < 0.5)),
        ...long.filter((l) => l.left < c.right).map((l) => {
          const left = kept.find((b) => Math.abs(l.top - b.top) < 0.5 && Math.abs(l.left - b.left) < 0.5);
          return new DOMRect(l.left, l.top, (left ? Math.min(c.right, left.right + dots) : c.right) - l.left, l.height);
        }),
      ];
    }
    return rects;
  };
  /** Union of the visible line boxes of the drawn text inside `e` (aria-hidden text is drawn too), the top and bottom of its ink,
   *  whether that text is one character hidden from screen readers (an icon drawn as a glyph), and on how many lines it stands
   *  (a piece of text whose ink shares at most half its height with another's stands on another line); null when it has none. */
  /** `area` keeps only text whose middle lies in it. */
  const textBox = (e: Element, skip?: (t: Element) => boolean, area?: DOMRect) => withPseudo(e, (): { box: Box; inkTop: number; inkBottom: number; glyph: boolean; lines: number } | null => {
    const walk = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
    let box: Box | null = null;
    let inkTop = Infinity;
    let inkBottom = -Infinity;
    let chars = 0;
    let spoken = false;
    const blocks: { top: number; bottom: number }[] = [];
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const p = n.parentElement;
      if (!p || !n.textContent?.trim() || p.closest('svg') || !drawn(p) || skip?.(p)) continue;
      const rects = visibleRects(n as Text, e).filter((b) => !area || (b.left + b.width / 2 >= area.left && b.left + b.width / 2 <= area.right && b.top + b.height / 2 >= area.top && b.top + b.height / 2 <= area.bottom));
      if (!rects.length) continue;
      chars += [...n.textContent.replace(/\s/g, '')].length;
      spoken ||= !p.closest('[aria-hidden="true"]');
      const ink = inkOf(n.textContent, p);
      for (const b of rects) {
        if (b.width <= 0 || b.height <= 0) continue;
        box = box
          ? { top: Math.min(box.top, b.top), bottom: Math.max(box.bottom, b.bottom), left: Math.min(box.left, b.left), right: Math.max(box.right, b.right) }
          : { top: b.top, bottom: b.bottom, left: b.left, right: b.right };
        // A text box is the font's ascent and descent around the baseline; its height over theirs is the scale it is drawn at.
        // Unscaled text is painted on the whole pixel nearest its baseline.
        const scale = b.height / (ink.ascent + ink.descent);
        const baseline = Math.abs(scale - 1) < 0.01 ? Math.round(b.top + ink.ascent) : b.top + ink.ascent * scale;
        blocks.push({ top: baseline - ink.up * scale, bottom: baseline + ink.down * scale });
        inkTop = Math.min(inkTop, baseline - ink.up * scale);
        inkBottom = Math.max(inkBottom, baseline + ink.down * scale);
      }
    }
    // Lines are the longest run of pieces each under the one before, so a tall glyph beside two lines does not join them.
    const under = (a: { top: number; bottom: number }, b: { top: number; bottom: number }) =>
      b.top > a.top && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) <= Math.min(a.bottom - a.top, b.bottom - b.top) / 2;
    blocks.sort((x, y) => x.top - y.top);
    const run = blocks.map(() => 1);
    blocks.forEach((b, i) => blocks.slice(0, i).forEach((a, j) => under(a, b) && (run[i] = Math.max(run[i]!, run[j]! + 1))));
    return box && { box, inkTop, inkBottom, glyph: chars === 1 && !spoken, lines: Math.max(0, ...run) };
  });
  /** Whether `e` draws a picture with its text: an image, canvas, video or SVG, or a box without text that it or its ::before or
   *  ::after paints (a fill, an image, a mask), at least 12 px each way, over or under the text: across from it, its middle above
   *  or below the text's ink, not reaching across all of it (an icon beside a one-line label or a badge in a corner is part of a
   *  key; a plate under the text is not a picture). */
  const pictured = (e: Element, text: Box & { inkTop: number; inkBottom: number }, area: DOMRect) => {
    const fills = (cs: CSSStyleDeclaration) =>
      cs.backgroundImage !== 'none' || !/^(transparent|rgba\(.*, 0\))$/.test(cs.backgroundColor) || (cs.maskImage || cs.getPropertyValue('-webkit-mask-image') || 'none') !== 'none';
    const painted = (g: Element) =>
      !g.textContent?.trim() && (fills(getComputedStyle(g)) || (['::before', '::after'] as const).some((at) => getComputedStyle(g, at).content !== 'none' && fills(getComputedStyle(g, at))));
    for (const g of e.querySelectorAll('*')) {
      if (g.parentElement?.closest('svg') || !drawn(g)) continue;
      if (!['IMG', 'CANVAS', 'VIDEO'].includes(g.tagName) && g.tagName.toLowerCase() !== 'svg' && !painted(g)) continue;
      const b = g.getBoundingClientRect();
      const x = b.left + b.width / 2;
      const y = b.top + b.height / 2;
      if (b.width < 12 || b.height < 12 || x < area.left || x > area.right || y < area.top || y > area.bottom) continue;
      if (b.left < text.right && b.right > text.left && ((y < text.inkTop && b.bottom < text.inkBottom) || (y > text.inkBottom && b.top > text.inkTop))) return true;
    }
    return false;
  };
  const seen = (c: string) => !/^transparent$|^rgba\(.*, 0\)$|\/ 0\)$/.test(c);
  /** Whether a box with style `cs` paints a ground: a fill, a background image, a border or a shadow. */
  const paints = (cs: CSSStyleDeclaration) =>
    cs.backgroundImage !== 'none' ||
    seen(cs.backgroundColor) ||
    cs.boxShadow !== 'none' ||
    (['Top', 'Right', 'Bottom', 'Left'] as const).some((s) => parseFloat(cs[`border${s}Width`]) > 0 && cs[`border${s}Style`] !== 'none' && seen(cs[`border${s}Color`]));
  /** The box `e`'s ::before or ::after is drawn in, read from a span styled as it (the pseudo-element hidden meanwhile). */
  const pseudoRect = (e: Element, at: 'before' | 'after') => {
    const cs = getComputedStyle(e, `::${at}`);
    const span = document.createElement('span');
    for (const prop of cs) span.style.setProperty(prop, cs.getPropertyValue(prop));
    span.style.setProperty('content', 'normal');
    span.textContent = [...cs.content.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]!.replace(/\\(.)/g, '$1')).join('');
    document.head.append(hide);
    e.setAttribute('data-ef-pseudo', at);
    if (at === 'before') e.prepend(span);
    else e.append(span);
    const r = span.getBoundingClientRect();
    span.remove();
    e.removeAttribute('data-ef-pseudo');
    hide.remove();
    return r;
  };
  /** The part of `g`'s box left drawn by the boxes above it that clip what overflows them. */
  const unclipped = (g: Element): Box => {
    const r = g.getBoundingClientRect();
    const box = { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
    for (let a = g.parentElement; a; a = a.parentElement) {
      const cs = getComputedStyle(a);
      const ab = a.getBoundingClientRect();
      if (cs.overflowX !== 'visible') {
        box.left = Math.max(box.left, ab.left + a.clientLeft);
        box.right = Math.min(box.right, ab.left + a.clientLeft + a.clientWidth);
      }
      if (cs.overflowY !== 'visible') {
        box.top = Math.max(box.top, ab.top + a.clientTop);
        box.bottom = Math.min(box.bottom, ab.top + a.clientTop + a.clientHeight);
      }
    }
    return box;
  };
  /** The box a key is seen as when it paints nothing on its own box (nor a ::before/::after that holds its text): the largest
   *  drawn box inside it that paints a ground and holds all of its text (`text` at the sides, its ink above and below), as far as
   *  it is not clipped; null when the key paints its own or nothing inside it does. */
  const groundOf = (b: Element, text: Box) => {
    const holds = (r: Box) => r.left <= text.left + 0.5 && r.right >= text.right - 0.5 && r.top <= text.top + 0.5 && r.bottom >= text.bottom - 0.5;
    if (paints(getComputedStyle(b))) return null;
    for (const at of ['before', 'after'] as const) {
      const cs = getComputedStyle(b, `::${at}`);
      if (cs.content !== 'none' && cs.display !== 'none' && paints(cs) && holds(pseudoRect(b, at))) return null;
    }
    let best: { e: Element; box: Box } | null = null;
    let area = 0;
    for (const g of b.querySelectorAll('*')) {
      if (g.closest('svg') || !drawn(g) || !paints(getComputedStyle(g))) continue;
      const r = unclipped(g);
      const size = (r.right - r.left) * (r.bottom - r.top);
      if (holds(r) && size > area) {
        best = { e: g, box: r };
        area = size;
      }
    }
    // A painted box as large as the key (a capsule's face) draws the key's own box.
    const kb = b.getBoundingClientRect();
    const r = best?.box;
    return r && [r.top - kb.top, r.bottom - kb.bottom, r.left - kb.left, r.right - kb.right].some((d) => Math.abs(d) > 0.5) ? best : null;
  };
  /** The zoom a canvas board draws `e` at: the scale of every transform between `e` and the board; 1 outside a board. */
  const zoomOf = (e: Element) => {
    const board = e.closest('[data-stub="Canvas"]');
    let z = 1;
    for (let p = e.parentElement; board && p && p !== board; p = p.parentElement) {
      const tf = getComputedStyle(p).transform;
      if (tf === 'none') continue;
      const m = new DOMMatrixReadOnly(tf);
      z *= Math.hypot(m.a, m.b);
    }
    return z;
  };
  /** Runs `read` with `e` and every box above it drawn untransformed (no tilt, no scale; each still a containing block), so
   *  `e` is read in its own frame; null, without running it, when nothing above `e` is transformed. */
  const inOwnFrame = <T,>(e: Element, read: () => T): T | null => {
    const props = ['transition', 'transform', 'rotate', 'scale', 'translate'];
    const moved: { s: CSSStyleDeclaration; was: [string, string][] }[] = [];
    for (let p: Element | null = e; p; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (props.slice(1).every((x) => cs.getPropertyValue(x) === 'none')) continue;
      const s = (p as HTMLElement).style;
      moved.push({ s, was: props.map((x) => [s.getPropertyValue(x), s.getPropertyPriority(x)]) });
      s.setProperty('transition', 'none', 'important');
      s.setProperty('transform', 'translate(0)', 'important');
      for (const x of props.slice(2)) s.setProperty(x, 'none', 'important');
    }
    if (!moved.length) return null;
    try {
      return read();
    } finally {
      // The transforms come back while transitions are still off, so none of them is animated back in.
      for (const { s, was } of moved) props.slice(1).forEach((x, i) => s.setProperty(x, was[i + 1]![0], was[i + 1]![1]));
      void getComputedStyle(e).transform;
      for (const { s, was } of moved) s.setProperty('transition', was[0]![0], was[0]![1]);
    }
  };
  /** The first drawn text in `e` outside `skip` and not drawn over one of `over` (a placeholder or tag laid on a control is the control's). */
  const firstText = (e: Element, skip: (t: Element) => boolean, over: DOMRect[]) => withPseudo(e, () => {
    const walk = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const p = n.parentElement;
      if (!p || !n.textContent?.trim() || p.closest('svg') || !drawn(p) || skip(p)) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const b = range.getBoundingClientRect();
      const x = b.left + b.width / 2;
      const y = b.top + b.height / 2;
      if (over.some((o) => x >= o.left && x <= o.right && y >= o.top && y <= o.bottom)) continue;
      if (b.width > 0) return { text: clip(n.textContent, 24), left: b.left };
    }
    return null;
  });

  const sharedSel = arg.shared.map((s) => `[data-stub="${s}"]`).join(', ');
  const found = new Map<Element, string>();
  for (const e of document.querySelectorAll(sharedSel)) {
    const s = stubOf(e)!;
    found.set(e, s === 'SRow' && (e as HTMLElement).dataset.compact != null ? 'SRow:compact' : s === 'Row' && (e as HTMLElement).dataset.height ? `Row:${(e as HTMLElement).dataset.height}` : s);
  }
  for (const e of document.querySelectorAll('[data-stub="KV"] > *, [data-stub="SideKV"] > *')) found.set(e, stubOf(e.parentElement!)!);
  for (const e of document.querySelectorAll('body *')) {
    if (found.has(e)) continue;
    const local = locals(e).find((l) => words(l).some((w) => arg.words.includes(w)));
    if (!local) continue;
    const s = getComputedStyle(e);
    const sideways =
      ((s.display === 'flex' || s.display === 'inline-flex') && !s.flexDirection.startsWith('column')) ||
      ((s.display === 'grid' || s.display === 'inline-grid') && s.gridTemplateColumns.split(' ').filter((x) => /px$/.test(x)).length >= 2);
    if (!sideways || e.querySelector(sharedSel) || !e.querySelector(arg.controls)) continue;
    found.set(e, `page:${local}`);
  }

  const isCompact = (e: Element) => {
    const d = (e as HTMLElement).dataset;
    return d.compact != null || d.height === 'compact' || d.size === 'compact';
  };
  /** The hash in a CSS module class: the same for every class of one module file. */
  const moduleOf = (e: Element) => [...e.classList].map((c) => /^_.+_([a-z0-9]{5})_\d+$/.exec(c)?.[1]).find((h) => !!h);
  const compactOf = (row: Element) => {
    if (isCompact(row)) return true;
    const part = row.parentElement?.closest('[data-stub]');
    return !!part && isCompact(part) && moduleOf(part) != null && moduleOf(part) === moduleOf(row);
  };

  const rows: RowM[] = [];
  for (const [row, kind] of found) {
    if (!shown(row)) continue;
    const rb = row.getBoundingClientRect();
    const inCtl = (t: Element) => {
      const c = t.closest(arg.controls);
      return !!c && c !== row && row.contains(c);
    };
    const ctls = [...row.querySelectorAll(arg.controls)].filter((c) => shown(c) && !(c.parentElement && inCtl(c.parentElement)));
    const label = firstText(row, inCtl, ctls.map((c) => c.getBoundingClientRect()));
    if (kind.startsWith('page:') && (!label || ctls.length === 0)) continue;
    const s = getComputedStyle(row);
    const z = zoomOf(row);
    const controls: Ctl[] = ctls.map((c) => {
      const b = c.getBoundingClientRect();
      const st = c.closest('[data-stub]');
      return {
        name: say(c),
        stub: st && st !== row && row.contains(st) ? stubOf(st) : null,
        h: r1(b.height / z),
        w: r1(b.width / z),
        top: r1((b.top - rb.top) / z),
        bottom: r1((rb.bottom - b.bottom) / z),
        left: r1((b.left - rb.left) / z),
        right: r1((rb.right - b.right) / z),
      };
    });
    rows.push({
      name: `${kind} "${label?.text ?? ''}"`,
      kind,
      compact: compactOf(row),
      h: r1(rb.height / z),
      w: r1(rb.width / z),
      padTop: r1(parseFloat(s.paddingTop)),
      padBottom: r1(parseFloat(s.paddingBottom)),
      labelLeft: label ? r1((label.left - rb.left) / z) : null,
      ctlRight: controls.length ? Math.min(...controls.map((c) => c.right)) : null,
      controls,
    });
  }

  const buttons: BtnM[] = [];
  for (const b of document.querySelectorAll('button, [role="button"]')) {
    if (!shown(b)) continue;
    const bb = b.getBoundingClientRect();
    // A key with no text of its own laid over its parent (a tile's or a row's hit area) is the key of the text drawn under it.
    const host = getComputedStyle(b).position === 'absolute' ? b.parentElement : null;
    const own = textBox(b);
    const under = (p: Element) => !!p.closest(arg.controls) && host!.contains(p.closest(arg.controls));
    const t = own ?? (host && textBox(host, under, bb));
    const z = zoomOf(b);
    const ground = own && groundOf(b, { ...own.box, top: own.inkTop, bottom: own.inkBottom });
    const gb = ground?.box ?? bb;
    const text = t && { top: r1((t.box.top - gb.top) / z), bottom: r1((gb.bottom - t.box.bottom) / z), left: r1((t.box.left - gb.left) / z), right: r1((gb.right - t.box.right) / z) };
    const ink = t && { top: r1((t.inkTop - gb.top) / z), bottom: r1((gb.bottom - t.inkBottom) / z) };
    const picturedBy = (x: NonNullable<typeof t>, box: DOMRect) => pictured(own ? b : host!, { ...x.box, inkTop: x.inkTop, inkBottom: x.inkBottom }, box);
    // Whether it is a card is read in its own frame: a tilt above it draws the pieces of one line at different heights.
    const form =
      t &&
      (inOwnFrame(b, () => {
        const fb = b.getBoundingClientRect();
        const ft = own ? textBox(b) : textBox(host!, under, fb);
        return { lines: ft?.lines ?? 0, picture: !!ft && picturedBy(ft, fb) };
      }) ?? { lines: t.lines, picture: picturedBy(t, bb) });
    const st = b.closest('[data-stub]');
    buttons.push({
      name: say(b),
      stub: st ? stubOf(st) : null,
      h: r1(bb.height / z),
      w: r1(bb.width / z),
      ...(z !== 1 && { zoom: Math.round(z * 1000) / 1000 }),
      ...(ground && { ground: { part: partOf(ground.e), h: r1((gb.bottom - gb.top) / z), w: r1((gb.right - gb.left) / z) } }),
      text,
      glyph: !!t?.glyph,
      lines: form?.lines ?? 0,
      picture: !!form?.picture,
      ink,
      centered: ink && Math.abs(ink.top - ink.bottom) <= 1,
    });
  }

  // What the pointer hits: points every STEP px along the lines through the target's middle that land on it or inside it,
  // so a pseudo-element grown past the drawn box counts and a neighbour drawn over it does not. A target found short where
  // it stands, out of sight or under the page's edge bars, is scrolled to the middle and measured again (this runs after
  // rows and keys are measured); one whose middle is then under something else keeps the first reading, or its drawn box.
  // `reach` is how far the hit area goes from the middle to the left and to the right.
  const STEP = arg.step;
  const hitBox = (e: Element, drawn: DOMRect, min: number) => {
    const on = (x: number, y: number) => {
      const t = document.elementFromPoint(x, y);
      return !!t && (t === e || e.contains(t));
    };
    const probe = (b: DOMRect) => {
      const cx = b.left + b.width / 2;
      const cy = b.top + b.height / 2;
      if (!on(cx, cy)) return null;
      const run = (dx: number, dy: number) => {
        let n = 0;
        while (n * STEP < min && on(cx + dx * (n + 1) * STEP, cy + dy * (n + 1) * STEP)) n += 1;
        return n;
      };
      const left = run(-1, 0);
      const right = run(1, 0);
      return { w: (1 + left + right) * STEP, h: (1 + run(0, -1) + run(0, 1)) * STEP, reach: [(left + 0.5) * STEP, (right + 0.5) * STEP] as [number, number] };
    };
    const here = probe(drawn);
    if (here && here.w >= min && here.h >= min) return here;
    e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    return probe(e.getBoundingClientRect()) ?? here ?? { w: drawn.width, h: drawn.height, reach: [drawn.width / 2, drawn.width / 2] as [number, number] };
  };
  /** A data mark on a time axis: a key its track places at a share of its width (`left` in %), its time. */
  const onAxis = (e: Element) => e instanceof HTMLElement && e.style.left.endsWith('%') && getComputedStyle(e).position === 'absolute';
  const hits: Hit[] = [];
  let clickable = 0;
  for (const e of document.querySelectorAll(`${arg.controls}, [tabindex]:not([tabindex="-1"])`)) {
    if (!shown(e)) continue;
    clickable += 1;
    const b = e.getBoundingClientRect();
    const z = zoomOf(e);
    if (b.width / z >= arg.hitMin && b.height / z >= arg.hitMin) continue;
    // Where the other marks of its track stand, read before measuring scrolls the page.
    const mid = (x: Element) => {
      const r = x.getBoundingClientRect();
      return r.left + r.width / 2;
    };
    const others = onAxis(e) ? [...e.parentElement!.children].filter((x) => x !== e && onAxis(x) && shown(x)).map((x) => mid(x) - mid(e)) : null;
    // A face of a 3D part turned edge-on: drawn as a sliver, its own box full size.
    const face = e as HTMLElement;
    const edgeOn =
      Math.min(b.width, b.height) / z < arg.edgeOn &&
      getComputedStyle(e).transform.startsWith('matrix3d') &&
      !!e.parentElement &&
      getComputedStyle(e.parentElement).transformStyle === 'preserve-3d' &&
      face.offsetWidth >= arg.hitMin &&
      face.offsetHeight >= arg.hitMin;
    const h = hitBox(e, b, arg.hitMin * z);
    if (h.w / z >= arg.hitMin && h.h / z >= arg.hitMin) continue;
    const near = (side: number) => {
      const d = others!.map((x) => x * side).filter((x) => x >= 0);
      return d.length ? r1(Math.min(...d) / z) : null;
    };
    hits.push({
      name: say(e),
      w: r1(h.w / z),
      h: r1(h.h / z),
      ...(others && { axis: { reach: [r1(h.reach[0] / z), r1(h.reach[1] / z)], next: [near(-1), near(1)] } }),
      ...(edgeOn && { edgeOn: { w: face.offsetWidth, h: face.offsetHeight } }),
    });
  }
  return { rows, buttons, hits, clickable };
}

/** Faults, the faults an EXCEPTIONS entry kept from counting, and the keys that draw no text (nothing of their text to measure). */
function violations(m: Measured): { faults: Violation[]; excused: Excused[]; textless: string[] } {
  const faults: Violation[] = [];
  const excused: Excused[] = [];
  const textless: string[] = [];
  const byProperty = (p: Property, rule: Rule) => EXCEPTIONS.findIndex((x) => x.property === p && x.rule === rule);
  const file = (v: Violation, by: number | null) => (by != null ? excused.push({ ...v, by }) : faults.push(v));
  for (const row of m.rows) {
    const g = row.compact ? RULES.rowControlGap.compact : RULES.rowControlGap.row;
    for (const c of row.controls) {
      const where = `${row.name} > ${c.name}`;
      const covers = c.top <= 1 && c.bottom <= 1 && row.controls.length === 1 && row.labelLeft === null;
      if (c.top < g || c.bottom < g) {
        const v: Violation = { rule: 'rowControlGap', where, measured: `top ${c.top} / bottom ${c.bottom} in ${row.h}`, need: `≥ ${g} each${row.compact ? ' (compact row)' : ''}` };
        file(v, covers ? byProperty('coversRow', 'rowControlGap') : null);
      }
      const past = Math.max(-c.top, -c.bottom, -c.left, -c.right);
      if (past > RULES.noClip) faults.push({ rule: 'noClip', where, measured: `${past} px past the row`, need: `≤ ${RULES.noClip}` });
    }
  }
  for (const b of m.buttons) {
    if (!b.text || !b.ink) {
      textless.push(b.name);
      continue;
    }
    const card = b.lines >= 2 ? `${b.lines} lines: ` : b.picture ? 'picture and text: ' : null;
    if (card != null && Math.min(b.ink.top, b.ink.bottom, b.text.left, b.text.right) < RULES.cardTextPad) {
      faults.push({ rule: 'cardTextPad', where: b.name, measured: `${card}ink top ${b.ink.top} / bottom ${b.ink.bottom}, text left ${b.text.left} / right ${b.text.right}`, need: `≥ ${RULES.cardTextPad} each` });
    }
    if (Math.abs(b.ink.top - b.ink.bottom) > RULES.buttonTextCentered) {
      const v: Violation = { rule: 'buttonTextCentered', where: b.name, measured: `${card ?? ''}ink top ${b.ink.top} / bottom ${b.ink.bottom}`, need: `differ ≤ ${RULES.buttonTextCentered}` };
      file(v, card != null ? byProperty('card', 'buttonTextCentered') : null);
    }
    const pad = Math.round(b.ground?.h ?? b.h) >= TALL_KEY ? RULES.buttonTextPad.tall : RULES.buttonTextPad.low;
    if (b.text.left < pad || b.text.right < pad) {
      const v: Violation = { rule: 'buttonTextPad', where: b.name, measured: `${card ?? ''}left ${b.text.left} / right ${b.text.right}`, need: `≥ ${pad} each` };
      file(v, card != null ? byProperty('card', 'buttonTextPad') : b.glyph ? byProperty('oneGlyph', 'buttonTextPad') : null);
    }
  }
  for (const h of m.hits) {
    const v: Violation = { rule: 'hitArea', where: h.name, measured: `${h.w}×${h.h}`, need: `≥ ${RULES.hitArea}×${RULES.hitArea}` };
    if (h.edgeOn) {
      file({ ...v, measured: `${v.measured}; edge-on face, own box ${h.edgeOn.w}×${h.edgeOn.h}` }, byProperty('edgeOn', 'hitArea'));
      continue;
    }
    const a = h.axis;
    if (!a || h.h < RULES.hitArea || !a.next.some((d) => d != null && d < RULES.hitArea)) {
      faults.push(v);
      continue;
    }
    // Along the axis it needs to reach half-way to the nearest mark on each side, and half of 24 where that mark is farther.
    // The browser hit-tests on whole pixels, so where two hit areas meet, the one drawn later takes up to 1 px past the midline.
    const need = a.next.map((d) => Math.min(RULES.hitArea, d ?? Infinity) / 2);
    const short = a.reach.some((r, i) => r < need[i]! - 1);
    const at = { ...v, measured: `${h.w}×${h.h}; reaches ${a.reach[0]} / ${a.reach[1]} toward marks ${a.next[0] ?? '–'} / ${a.next[1] ?? '–'} away`, need: `across ≥ ${RULES.hitArea}; along, half-way to a mark nearer than ${RULES.hitArea} (${need.map((x) => Math.round(x * 10) / 10).join(' / ')})` };
    file(at, short ? null : byProperty('axisMark', 'hitArea'));
  }
  return { faults, excused, textless };
}

const OUT = process.env.EF_LAYOUT_OUT;
const STRICT = process.env.EF_LAYOUT_STRICT === '1';
const PARTS = 'layout-rules-parts';
const TOTAL = (MAIN.length + STACK.length) * VIEWPORTS.length * LANGS.length * THEMES.length;

async function open(page: Page, url: string, w: number, h: number) {
  await page.setViewportSize({ width: w, height: h });
  await page.goto('about:blank');
  await page.goto(url);
  await settle(page);
}

const cases = [...MAIN.map((r) => ['main', r] as const), ...STACK.map((r) => ['stack', r] as const)];
test.skip(!OUT && !STRICT, 'set EF_LAYOUT_OUT or EF_LAYOUT_STRICT=1');
for (const [win, route] of cases) {
  for (const [w, h] of VIEWPORTS) {
    for (const lang of LANGS) {
      for (const theme of THEMES) {
        const extra = `${lang === 'zh-Hans' ? '' : `&lang=${lang}`}&theme=${theme}&still=1`;
        const sep = route.includes('?') ? '' : '?';
        const url = win === 'main' ? `main.html#/${route}${sep}${extra}` : `stack.html#${route}${sep}${extra}`;
        const name = `${win}:${route}`;
        test(`layout rules on ${name} at ${w}×${h} ${lang} ${theme}`, async ({ page }, info) => {
          await open(page, url, w, h);
          if (win === 'main') await expect(page.locator('main').first()).toBeVisible();
          else await expect(page.locator('[data-surface-root]').first()).toBeAttached();
          const m = await page.evaluate(measure, { shared: SHARED_ROWS, words: ROW_WORDS, controls: CONTROLS, hitMin: RULES.hitArea, step: HIT_STEP, edgeOn: EDGE_ON });
          expect(m.rows.length + m.buttons.length + m.clickable, 'rows, keys and click targets measured').toBeGreaterThan(0);
          const { faults: v, excused, textless } = violations(m);
          if (OUT) {
            const report: PageReport = { route: name, viewport: `${w}x${h}`, lang, theme, rows: m.rows, buttons: m.buttons, clickable: m.clickable, violations: v, excused, textless };
            const dir = join(info.project.outputDir, PARTS);
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, `${info.testId}.json`), JSON.stringify(report), 'utf8');
          }
          if (STRICT) for (const rule of Object.keys(RULES) as Rule[]) expect.soft(v.filter((x) => x.rule === rule).length, rule).toBe(0);
        });
      }
    }
  }
}

// Each worker merges what all workers have written so far; the last one to finish sees every page.
test.afterAll(async ({}, info) => {
  if (!OUT) return;
  const dir = join(info.project.outputDir, PARTS);
  if (!existsSync(dir)) return;
  const pages = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as PageReport)
    .sort((a, b) => `${a.route} ${a.viewport} ${a.lang} ${a.theme}`.localeCompare(`${b.route} ${b.viewport} ${b.lang} ${b.theme}`));
  const target = join(OUT, 'layout.json');
  if (existsSync(target) && (JSON.parse(readFileSync(target, 'utf8')) as { summary: { conditions: number } }).summary.conditions > pages.length) return;
  const byRule = Object.fromEntries(Object.keys(RULES).map((r) => [r, 0])) as Record<Rule, number>;
  const byPage: Record<string, Record<string, number>> = {};
  for (const p of pages) {
    const at = (byPage[p.route] ??= { total: 0 });
    for (const x of p.violations) {
      byRule[x.rule] += 1;
      at.total = (at.total ?? 0) + 1;
      at[x.rule] = (at[x.rule] ?? 0) + 1;
    }
  }
  const summary = {
    conditions: pages.length,
    expected: TOTAL,
    rows: pages.reduce((n, p) => n + p.rows.length, 0),
    buttons: pages.reduce((n, p) => n + p.buttons.length, 0),
    /** Keys that draw no text, neither inside nor under them: nothing of their text to measure; each page lists them by name. */
    textless: pages.reduce((n, p) => n + p.textless.length, 0),
    byRule,
    byPage,
  };
  const exceptions = EXCEPTIONS.map(({ part, rule, reason }, i) => ({
    part,
    rule,
    reason,
    excused: pages.reduce((n, p) => n + p.excused.filter((x) => x.by === i).length, 0),
  }));
  mkdirSync(OUT, { recursive: true });
  const tmp = `${target}.${info.workerIndex}.tmp`;
  writeFileSync(tmp, JSON.stringify({ rules: RULES, exceptions, pages, summary }), 'utf8');
  renameSync(tmp, target);
  console.log(`LAYOUT ${pages.length}/${TOTAL} conditions, ${summary.rows} rows, ${summary.buttons} keys; faults by rule: ${Object.entries(byRule).map(([r, n]) => `${r} ${n}`).join(', ')}`);
});
