import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { settle } from './shots.ts';

// Geometry of rows and keys on every page, against the size rules in RULES. Reports only; EF_LAYOUT_STRICT=1 makes each rule's
// count an assertion, EF_LAYOUT_OUT=<dir> writes every measure and fault to <dir>/layout.json.
//
// How a row is found:
//  - shared rows by their own mark: [data-stub] in SHARED_ROWS, and each child of [data-stub="KV"] / [data-stub="SideKV"];
//  - a page's own row by its CSS module class (the build names it `_<local>_<hash>_<line>`): a local name with a word in ROW_WORDS
//    (camelCase split, so `kvRow` counts and `inline` does not), laid out sideways (flex row, or grid with two or more
//    columns), holding a control and a label outside it, and holding no shared row.
// A control is CONTROLS below, outermost only; the label is the row's first visible text outside its controls.

/** The size rules; the row gaps are the --ef-row-pad-y tokens. */
const RULES = {
  /** px a control in a row keeps above and below it; compact is the narrow column's rows (COMPACT_ROWS). */
  rowControlGap: { row: 8, compact: 6 },
  /** px by which a key's text may sit off its vertical middle. */
  buttonTextCentered: 1,
  /** px between a key's text and its left and right edges (keys without text are exempt). */
  buttonTextPad: 8,
  /** Smallest clickable width and height, px: what the pointer hits, a pseudo-element grown past the drawn box included. */
  hitArea: 24,
  /** px a control in a row may reach past the row's box. */
  noClip: 0.5,
} as const;
type Rule = keyof typeof RULES;

const SHARED_ROWS = ['SRow', 'Row', 'OptionRow', 'ClipRow', 'DarkRow', 'DeviceRow', 'DocRow', 'ExpandRow', 'MailRow', 'PalRow', 'ParamRow', 'PhraseRow'];
/** Row kinds held to the compact gap: SRow in an SRowCompactScope, and KV's bar looks. */
const COMPACT_ROWS = ['SRow:compact', 'KV:row', 'KV:pop'];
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
type RowM = { name: string; kind: string; h: number; w: number; padTop: number; padBottom: number; labelLeft: number | null; ctlRight: number | null; controls: Ctl[] };
type Box = { top: number; bottom: number; left: number; right: number };
type BtnM = { name: string; stub: string | null; h: number; w: number; text: Box | null; centered: boolean | null };
type Hit = { name: string; w: number; h: number };
type Measured = { rows: RowM[]; buttons: BtnM[]; hits: Hit[]; clickable: number };
type Violation = { rule: Rule; where: string; measured: string; need: string };
type PageReport = { route: string; viewport: string; lang: string; theme: string; rows: RowM[]; buttons: BtnM[]; clickable: number; violations: Violation[] };

/** Runs in the page: rows, keys and undersized click targets. */
function measure(arg: { shared: string[]; words: string[]; controls: string; hitMin: number }): Measured {
  const r1 = (n: number) => Math.round(n * 10) / 10;
  const shown = (e: Element) => {
    if (!e.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || e.closest('[aria-hidden="true"]')) return false;
    const b = e.getBoundingClientRect();
    return b.width > 2 && b.height > 2;
  };
  const clip = (s: string | null | undefined, n = 28) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const locals = (e: Element) => [...e.classList].map((c) => /^_(.+)_[a-z0-9]{5}_\d+$/.exec(c)?.[1]).filter((c): c is string => !!c);
  const words = (local: string) => local.split(/(?=[A-Z])|[-_]/).map((w) => w.toLowerCase());
  const stubOf = (e: Element) => (e as HTMLElement).dataset.stub ?? null;
  const say = (e: Element) => {
    const stub = e.closest('[data-stub]');
    const own = stub && (stub === e || stub.contains(e)) ? `[${stubOf(stub)}]` : '';
    const loc = locals(e)[0];
    return `${e.tagName.toLowerCase()}${own}${loc ? `.${loc}` : ''} "${clip(e.getAttribute('aria-label') ?? e.textContent)}"`;
  };
  /** Union of the boxes of the visible text inside `e`; null when it has none. */
  const textBox = (e: Element, skip?: (t: Element) => boolean): Box | null => {
    const walk = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
    let box: Box | null = null;
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const p = n.parentElement;
      if (!p || !n.textContent?.trim() || p.closest('svg') || !shown(p) || skip?.(p)) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const b of range.getClientRects()) {
        if (b.width <= 0 || b.height <= 0) continue;
        box = box
          ? { top: Math.min(box.top, b.top), bottom: Math.max(box.bottom, b.bottom), left: Math.min(box.left, b.left), right: Math.max(box.right, b.right) }
          : { top: b.top, bottom: b.bottom, left: b.left, right: b.right };
      }
    }
    return box;
  };
  /** The first visible text in `e` outside `skip`. */
  const firstText = (e: Element, skip: (t: Element) => boolean) => {
    const walk = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const p = n.parentElement;
      if (!p || !n.textContent?.trim() || p.closest('svg') || !shown(p) || skip(p)) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const b = range.getBoundingClientRect();
      if (b.width > 0) return { text: clip(n.textContent, 24), left: b.left };
    }
    return null;
  };

  const sharedSel = arg.shared.map((s) => `[data-stub="${s}"]`).join(', ');
  const found = new Map<Element, string>();
  for (const e of document.querySelectorAll(sharedSel)) {
    const s = stubOf(e)!;
    found.set(e, s === 'SRow' && (e as HTMLElement).dataset.compact != null ? 'SRow:compact' : s === 'Row' && (e as HTMLElement).dataset.height ? `Row:${(e as HTMLElement).dataset.height}` : s);
  }
  for (const e of document.querySelectorAll('[data-stub="KV"] > *, [data-stub="SideKV"] > *')) {
    const list = e.parentElement as HTMLElement;
    const look = list.dataset.look;
    found.set(e, stubOf(list) === 'KV' && look && look !== 'list' ? `KV:${look}` : stubOf(list)!);
  }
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

  const rows: RowM[] = [];
  for (const [row, kind] of found) {
    if (!shown(row)) continue;
    const rb = row.getBoundingClientRect();
    const inCtl = (t: Element) => {
      const c = t.closest(arg.controls);
      return !!c && c !== row && row.contains(c);
    };
    const ctls = [...row.querySelectorAll(arg.controls)].filter((c) => shown(c) && !(c.parentElement && inCtl(c.parentElement)));
    const label = firstText(row, inCtl);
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
    const t = textBox(b);
    const text = t && { top: r1(t.top - bb.top), bottom: r1(bb.bottom - t.bottom), left: r1(t.left - bb.left), right: r1(bb.right - t.right) };
    const st = b.closest('[data-stub]');
    buttons.push({ name: say(b), stub: st ? stubOf(st) : null, h: r1(bb.height), w: r1(bb.width), text, centered: text && Math.abs(text.top - text.bottom) <= 1 });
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

function violations(m: Measured): Violation[] {
  const out: Violation[] = [];
  for (const row of m.rows) {
    const g = COMPACT_ROWS.includes(row.kind) ? RULES.rowControlGap.compact : RULES.rowControlGap.row;
    for (const c of row.controls) {
      const where = `${row.name} > ${c.name}`;
      if (c.top < g || c.bottom < g) out.push({ rule: 'rowControlGap', where, measured: `top ${c.top} / bottom ${c.bottom} in ${row.h}`, need: `≥ ${g} each` });
      const past = Math.max(-c.top, -c.bottom, -c.left, -c.right);
      if (past > RULES.noClip) out.push({ rule: 'noClip', where, measured: `${past} px past the row`, need: `≤ ${RULES.noClip}` });
    }
  }
  for (const b of m.buttons) {
    if (!b.text) continue;
    const off = Math.abs(b.text.top - b.text.bottom);
    if (off > RULES.buttonTextCentered) out.push({ rule: 'buttonTextCentered', where: b.name, measured: `top ${b.text.top} / bottom ${b.text.bottom}`, need: `differ ≤ ${RULES.buttonTextCentered}` });
    if (b.text.left < RULES.buttonTextPad || b.text.right < RULES.buttonTextPad) {
      out.push({ rule: 'buttonTextPad', where: b.name, measured: `left ${b.text.left} / right ${b.text.right}`, need: `≥ ${RULES.buttonTextPad} each` });
    }
  }
  for (const h of m.hits) out.push({ rule: 'hitArea', where: h.name, measured: `${h.w}×${h.h}`, need: `≥ ${RULES.hitArea}×${RULES.hitArea}` });
  return out;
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
// A report or a strict run is asked for by name; a plain e2e run does not spend its time here.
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
          const m = await page.evaluate(measure, { shared: SHARED_ROWS, words: ROW_WORDS, controls: CONTROLS, hitMin: RULES.hitArea });
          expect(m.rows.length + m.buttons.length + m.clickable, 'rows, keys and click targets measured').toBeGreaterThan(0);
          const v = violations(m);
          if (OUT) {
            const report: PageReport = { route: name, viewport: `${w}x${h}`, lang, theme, rows: m.rows, buttons: m.buttons, clickable: m.clickable, violations: v };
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
    byRule,
    byPage,
  };
  mkdirSync(OUT, { recursive: true });
  const tmp = `${target}.${info.workerIndex}.tmp`;
  writeFileSync(tmp, JSON.stringify({ rules: RULES, pages, summary }), 'utf8');
  renameSync(tmp, target);
  console.log(`LAYOUT ${pages.length}/${TOTAL} conditions, ${summary.rows} rows, ${summary.buttons} keys; faults by rule: ${Object.entries(byRule).map(([r, n]) => `${r} ${n}`).join(', ')}`);
});
