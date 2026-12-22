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
// A key's text is centred by its ink (ui-rules.md R4 v2, decisions.md 16): CJK characters by their glyphs, Latin letters and
// digits from the cap top to the baseline; other marks by their glyphs only in a text that has neither.
// What a rule is not applied to is EXCEPTIONS; layout.json lists each entry with the faults it excused.

/** The size rules of ui-rules.md; the row gap is the --ef-row-pad-y token. */
const RULES = {
  /** px a control in a row keeps above and below it, in a normal and in a compact row. */
  rowControlGap: { row: 8, compact: 6 },
  /** px by which a key's text ink may sit off its vertical middle. */
  buttonTextCentered: 1,
  /** px between a key's text and its left and right edges, for keys lower than 32 and for 32 and up (keys without text are exempt). */
  buttonTextPad: { low: 10, tall: 12 },
  /** Smallest clickable width and height, px: what the pointer hits, a pseudo-element grown past the drawn box included. */
  hitArea: 24,
  /** px a control in a row may reach past the row's box. */
  noClip: 0.5,
} as const;
type Rule = keyof typeof RULES;

/** Measured properties an exception can name instead of a part. */
type Property = 'coversRow' | 'oneGlyph';
/** `part` is the element as the report names it without its text: `button[Tabs].tab` is a button inside data-stub="Tabs" with CSS module class `tab`; `when` keeps only those matching a selector. */
/** `floor` keeps a buttonTextPad entry from excusing text nearer the edge than that (ui-rules.md R6, text to container edge). */
type Exception = { part: string; rule: Rule; reason: string; when?: string; property?: Property; floor?: number };
/** Height from which a key needs the tall text padding. */
const TALL_KEY = 32;
/** px from text to its container's edges, for what is not a key (ui-rules.md R6). */
const TEXT_EDGE = 8;

const EXCEPTIONS: Exception[] = [
  // Cells the rules file names as not keys (ui-rules.md R4 v2): a picture or icon with a name and often more lines.
  { part: 'button[Tabs].tab', when: '[data-icon]', rule: 'buttonTextCentered', reason: 'tab cell: the name sits under a 24 px icon, low in the cell' },
  { part: 'button[Tabs].tab', when: '[data-icon]', rule: 'buttonTextPad', floor: TEXT_EDGE, reason: 'tab cell, not a key: its name, under the icon, is held to R6 (8 px to the cell edge) instead of R4' },
  { part: 'button[RailCell].cell', rule: 'buttonTextCentered', reason: 'side rail cell: the name sits under a 20 px glyph' },
  { part: 'button[RailCell].cell', rule: 'buttonTextPad', reason: 'side rail cell: the name is centred under its glyph in a rail of fixed width' },
  { part: 'div[TopicCell].card', rule: 'buttonTextCentered', reason: 'topic card: a title over a one-line summary, a tag or time at the right' },
  { part: 'div[TopicCell].card', rule: 'buttonTextPad', reason: 'topic card: title and summary end in … at the card edge' },
  { part: 'button[FitCell].cell', rule: 'buttonTextCentered', reason: 'wardrobe cell: the name is a caption in a band under a 128 px picture' },
  { part: 'button[FitCell].cell', rule: 'buttonTextPad', reason: 'wardrobe cell: the caption starts at the band edge under the picture' },
  { part: 'button[PkgRow].who', rule: 'buttonTextCentered', reason: 'package row head: an avatar block beside a name over its English name' },
  { part: 'button[PkgRow].who', rule: 'buttonTextPad', reason: 'package row head: avatar and name fill the first column of the row' },
  { part: 'button[MailRow]', rule: 'buttonTextCentered', reason: 'mail row: a vertical kind block, a title over a sub line' },
  { part: 'button[MailRow]', rule: 'buttonTextPad', reason: 'mail row: title and sub line end in … at the row edge' },
  { part: 'button[Canvas].node', when: '[data-shape="card"]', rule: 'buttonTextCentered', reason: 'canvas card node: an icon block beside a title over tag, length or description lines' },
  { part: 'button[Canvas].node', when: '[data-shape="card"]', rule: 'buttonTextPad', reason: 'canvas card node: the title ends in … and the lines wrap at the node edge' },
  // The rule cannot apply by its own words.
  { part: 'a key that covers its row (full height, the row\'s only control, no text of the row off the key)', property: 'coversRow', rule: 'rowControlGap', reason: 'the row is itself one key: no control stands inside a row' },
  { part: 'a key whose only text is one character hidden from screen readers (an icon drawn as a glyph: i, +, ↩)', property: 'oneGlyph', rule: 'buttonTextPad', reason: 'no label to pad; the glyph is still held to the centre' },
];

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
/** `text` is the line boxes of the key's text and `ink` its ink, both as distances in from the key's edges. */
type BtnM = {
  name: string;
  stub: string | null;
  h: number;
  w: number;
  text: Box | null;
  /** The text is one character hidden from screen readers: an icon drawn as a glyph. */
  glyph: boolean;
  ink: { top: number; bottom: number } | null;
  centered: boolean | null;
  /** Indexes into EXCEPTIONS of the part entries that name this key. */
  excusedBy: number[];
};
type Hit = { name: string; w: number; h: number };
type Measured = { rows: RowM[]; buttons: BtnM[]; hits: Hit[]; clickable: number };
type Violation = { rule: Rule; where: string; measured: string; need: string };
type Excused = Violation & { by: number };
type PageReport = { route: string; viewport: string; lang: string; theme: string; rows: RowM[]; buttons: BtnM[]; clickable: number; violations: Violation[]; excused: Excused[]; textless: string[] };

/** Runs in the page: rows, keys and undersized click targets. */
function measure(arg: { shared: string[]; words: string[]; controls: string; hitMin: number; parts: ({ part: string; when?: string | undefined } | null)[] }): Measured {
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
  /** Union of the line boxes of the drawn text inside `e` (aria-hidden text is drawn too), the top and bottom of its ink, and
   *  whether that text is one character hidden from screen readers (an icon drawn as a glyph); null when it has none. */
  /** `area` keeps only text whose middle lies in it. */
  const textBox = (e: Element, skip?: (t: Element) => boolean, area?: DOMRect) => withPseudo(e, (): { box: Box; inkTop: number; inkBottom: number; glyph: boolean } | null => {
    const walk = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
    let box: Box | null = null;
    let inkTop = Infinity;
    let inkBottom = -Infinity;
    let chars = 0;
    let spoken = false;
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const p = n.parentElement;
      if (!p || !n.textContent?.trim() || p.closest('svg') || !drawn(p) || skip?.(p)) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const rects = [...range.getClientRects()].filter((b) => !area || (b.left + b.width / 2 >= area.left && b.left + b.width / 2 <= area.right && b.top + b.height / 2 >= area.top && b.top + b.height / 2 <= area.bottom));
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
        inkTop = Math.min(inkTop, baseline - ink.up * scale);
        inkBottom = Math.max(inkBottom, baseline + ink.down * scale);
      }
    }
    return box && { box, inkTop, inkBottom, glyph: chars === 1 && !spoken };
  });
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
    const controls: Ctl[] = ctls.map((c) => {
      const b = c.getBoundingClientRect();
      const st = c.closest('[data-stub]');
      return {
        name: say(c),
        stub: st && st !== row && row.contains(st) ? stubOf(st) : null,
        h: r1(b.height),
        w: r1(b.width),
        top: r1(b.top - rb.top),
        bottom: r1(rb.bottom - b.bottom),
        left: r1(b.left - rb.left),
        right: r1(rb.right - b.right),
      };
    });
    rows.push({
      name: `${kind} "${label?.text ?? ''}"`,
      kind,
      compact: compactOf(row),
      h: r1(rb.height),
      w: r1(rb.width),
      padTop: r1(parseFloat(s.paddingTop)),
      padBottom: r1(parseFloat(s.paddingBottom)),
      labelLeft: label ? r1(label.left - rb.left) : null,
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
    const t = textBox(b) ?? (host && textBox(host, (p) => !!p.closest(arg.controls) && host.contains(p.closest(arg.controls)), bb));
    const text = t && { top: r1(t.box.top - bb.top), bottom: r1(bb.bottom - t.box.bottom), left: r1(t.box.left - bb.left), right: r1(bb.right - t.box.right) };
    const ink = t && { top: r1(t.inkTop - bb.top), bottom: r1(bb.bottom - t.inkBottom) };
    const st = b.closest('[data-stub]');
    const part = partOf(b);
    const excusedBy = arg.parts.flatMap((x, i) => (x && x.part === part && (!x.when || b.matches(x.when)) ? [i] : []));
    buttons.push({
      name: say(b),
      stub: st ? stubOf(st) : null,
      h: r1(bb.height),
      w: r1(bb.width),
      text,
      glyph: !!t?.glyph,
      ink,
      centered: ink && Math.abs(ink.top - ink.bottom) <= 1,
      excusedBy,
    });
  }

  // What the pointer hits: points every STEP px along the lines through the target's middle that land on it or inside it,
  // so a pseudo-element grown past the drawn box counts and a neighbour drawn over it does not. A target found short where
  // it stands, out of sight or under the page's edge bars, is scrolled to the middle and measured again (this runs after
  // rows and keys are measured); one whose middle is then under something else keeps the first reading, or its drawn box.
  const STEP = 0.25;
  const hitBox = (e: Element, drawn: DOMRect) => {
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
        while (n * STEP < arg.hitMin && on(cx + dx * (n + 1) * STEP, cy + dy * (n + 1) * STEP)) n += 1;
        return n;
      };
      return { w: (1 + run(-1, 0) + run(1, 0)) * STEP, h: (1 + run(0, -1) + run(0, 1)) * STEP };
    };
    const here = probe(drawn);
    if (here && here.w >= arg.hitMin && here.h >= arg.hitMin) return here;
    e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    return probe(e.getBoundingClientRect()) ?? here ?? { w: drawn.width, h: drawn.height };
  };
  const hits: Hit[] = [];
  let clickable = 0;
  for (const e of document.querySelectorAll(`${arg.controls}, [tabindex]:not([tabindex="-1"])`)) {
    if (!shown(e)) continue;
    clickable += 1;
    const b = e.getBoundingClientRect();
    if (b.width >= arg.hitMin && b.height >= arg.hitMin) continue;
    const h = hitBox(e, b);
    if (h.w < arg.hitMin || h.h < arg.hitMin) hits.push({ name: say(e), w: r1(h.w), h: r1(h.h) });
  }
  return { rows, buttons, hits, clickable };
}

/** Faults, the faults an EXCEPTIONS entry kept from counting, and the keys that draw no text (R4 has nothing to measure). */
function violations(m: Measured): { faults: Violation[]; excused: Excused[]; textless: string[] } {
  const faults: Violation[] = [];
  const excused: Excused[] = [];
  const textless: string[] = [];
  const byProperty = (p: Property, rule: Rule) => EXCEPTIONS.findIndex((x) => x.property === p && x.rule === rule);
  const file = (v: Violation, by: number[]) => (by.length ? excused.push({ ...v, by: by[0]! }) : faults.push(v));
  for (const row of m.rows) {
    const g = row.compact ? RULES.rowControlGap.compact : RULES.rowControlGap.row;
    for (const c of row.controls) {
      const where = `${row.name} > ${c.name}`;
      const covers = c.top <= 1 && c.bottom <= 1 && row.controls.length === 1 && row.labelLeft === null;
      if (c.top < g || c.bottom < g) {
        const v: Violation = { rule: 'rowControlGap', where, measured: `top ${c.top} / bottom ${c.bottom} in ${row.h}`, need: `≥ ${g} each${row.compact ? ' (compact row)' : ''}` };
        file(v, covers ? [byProperty('coversRow', 'rowControlGap')] : []);
      }
      const past = Math.max(-c.top, -c.bottom, -c.left, -c.right);
      if (past > RULES.noClip) faults.push({ rule: 'noClip', where, measured: `${past} px past the row`, need: `≤ ${RULES.noClip}` });
    }
  }
  for (const b of m.buttons) {
    const own = (rule: Rule) => b.excusedBy.filter((i) => EXCEPTIONS[i]!.rule === rule);
    if (!b.text || !b.ink) {
      textless.push(b.name);
      continue;
    }
    const off = Math.abs(b.ink.top - b.ink.bottom);
    if (off > RULES.buttonTextCentered) {
      file({ rule: 'buttonTextCentered', where: b.name, measured: `ink top ${b.ink.top} / bottom ${b.ink.bottom}`, need: `differ ≤ ${RULES.buttonTextCentered}` }, own('buttonTextCentered'));
    }
    const pad = Math.round(b.h) >= TALL_KEY ? RULES.buttonTextPad.tall : RULES.buttonTextPad.low;
    if (b.text.left < pad || b.text.right < pad) {
      const by = own('buttonTextPad');
      const floor = by.length ? EXCEPTIONS[by[0]!]!.floor : undefined;
      const v: Violation = { rule: 'buttonTextPad', where: b.name, measured: `left ${b.text.left} / right ${b.text.right}`, need: `≥ ${pad} each` };
      if (floor != null && (b.text.left < floor || b.text.right < floor)) faults.push({ ...v, need: `≥ ${floor} each (R6, not a key)` });
      else file(v, by.length || !b.glyph ? by : [byProperty('oneGlyph', 'buttonTextPad')]);
    }
  }
  for (const h of m.hits) faults.push({ rule: 'hitArea', where: h.name, measured: `${h.w}×${h.h}`, need: `≥ ${RULES.hitArea}×${RULES.hitArea}` });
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
          const parts = EXCEPTIONS.map((x) => (x.property ? null : { part: x.part, when: x.when }));
          const m = await page.evaluate(measure, { shared: SHARED_ROWS, words: ROW_WORDS, controls: CONTROLS, hitMin: RULES.hitArea, parts });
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
    /** Keys that draw no text, neither inside nor under them: R4 has nothing to measure; each page lists them by name. */
    textless: pages.reduce((n, p) => n + p.textless.length, 0),
    byRule,
    byPage,
  };
  const exceptions = EXCEPTIONS.map(({ part, when, rule, reason, floor }, i) => ({
    part: when ? `${part}${when}` : part,
    rule,
    ...(floor != null && { floor }),
    reason,
    excused: pages.reduce((n, p) => n + p.excused.filter((x) => x.by === i).length, 0),
  }));
  mkdirSync(OUT, { recursive: true });
  const tmp = `${target}.${info.workerIndex}.tmp`;
  writeFileSync(tmp, JSON.stringify({ rules: RULES, exceptions, pages, summary }), 'utf8');
  renameSync(tmp, target);
  console.log(`LAYOUT ${pages.length}/${TOTAL} conditions, ${summary.rows} rows, ${summary.buttons} keys; faults by rule: ${Object.entries(byRule).map(([r, n]) => `${r} ${n}`).join(', ')}`);
});
