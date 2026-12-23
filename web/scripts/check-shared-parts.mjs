// Lists page stylesheets that draw a shared part themselves (a key, a row, a dialog, tabs, a title, a tag, a card) instead of
// using src/ui; exits 1 on any. A rule listed (file + selector) in check-shared-parts.exceptions.json, which no shared part can
// draw without changing its colour or shape, is not counted.
// A rule draws a part when the class names of its subject (the last compound of a selector, ::before/::after skipped) hold
// one of the part's WORDS (camelCase split, read right to left, so `cardHead` is a title) and it sets what the part's test
// in DRAWS asks for. A subject with no such word that is a `button` element is a key.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';

/** Directories under src/ whose stylesheets are checked; src/ui and src/design hold the parts and tokens. */
const DIRS = ['pages', 'features', 'surfaces', 'shell', 'guide', 'charts'];

/** Class-name words that name a part, as the page stylesheets write them. */
const WORDS = {
  button: ['btn', 'btns', 'button', 'buttons', 'key', 'keys', 'ikey'],
  row: ['row', 'rows', 'line', 'item', 'trow', 'srow', 'crow'],
  dialog: ['dialog', 'modal', 'sheet', 'confirm', 'pop', 'popup'],
  tab: ['tab', 'tabs', 'seg'],
  title: ['title', 'head', 'heading', 'hd', 'lhead', 'ihead', 'ititle'],
  tag: ['tag', 'tags', 'chip', 'chips', 'badge', 'pill', 'xchip', 'ctag', 'tagt'],
  card: ['card', 'cards', 'panel', 'tile', 'kcard'],
};

/** What to use instead. */
const FIX = {
  button: '用 ui/Btn（variant=primary|secondary|ghost|danger|text|link|dark，size=…）、ui/IconBtn 或 ui/game 的按键代替自绘按键',
  row: '用 ui/SRow（窄列放进 SRowCompactScope）、ui/Row 或 ui/game 的行部件代替自绘行',
  dialog: '用 ui/Dialog、ui/Sheet 或 ui/game/Pop 代替自绘对话框',
  tab: '用 ui/Tabs、ui/game/GameTabs 或 ui/game/WikiTabs 代替自绘页签',
  title: '用 ui/SecHead 或 ui/game/PanelHead 代替自绘标题',
  tag: '用 ui/StatusTag、ui/Pill、ui/EffectTag 或 ui/game/TechTag 代替自绘标签',
  card: '用 ui/game/GameFrame 代替自绘卡片',
};

const NONE = /^(none|transparent|0|0px|initial|inherit|unset|auto)$/i;

function has(decls, test) {
  return decls.filter((d) => test(d.prop) && !NONE.test(d.value.replace(/\s*!important$/, '').trim()));
}
const looks = (d) => [...has(d, (p) => /^background(-color|-image)?$/.test(p)), ...has(d, (p) => /^border(-(top|right|bottom|left|block|inline)(-start|-end)?)?(-width|-color|-style)?$/.test(p)), ...has(d, (p) => p === 'box-shadow')];
const pads = (d) => has(d, (p) => /^padding(-|$)/.test(p));
const heights = (d) => has(d, (p) => p === 'height' || p === 'min-height');
const fonts = (d) => has(d, (p) => p === 'font-size' || p === 'font');
function sideways(d) {
  const display = d.filter((x) => x.prop === 'display').at(-1)?.value ?? '';
  if (/^(inline-)?flex\b/.test(display)) return d.some((x) => x.prop === 'flex-direction' && /column/.test(x.value)) ? [] : d.filter((x) => x.prop === 'display');
  if (/^(inline-)?grid\b/.test(display)) return d.filter((x) => x.prop === 'grid-template-columns' || x.prop === 'grid-template' || (x.prop === 'grid-auto-flow' && /column/.test(x.value)));
  return [];
}

/** Per part: the declarations that show the rule draws it, or null. */
const DRAWS = {
  button: (d) => both(looks(d), [...pads(d), ...heights(d)]),
  tab: (d) => both(looks(d), [...pads(d), ...heights(d)]),
  tag: (d) => both(looks(d), [...pads(d), ...heights(d)]),
  dialog: (d) => both(looks(d), [...pads(d), ...has(d, (p) => p === 'width' || p === 'max-width'), ...d.filter((x) => x.prop === 'position' && x.value === 'fixed')]),
  card: (d) => both(looks(d), pads(d)),
  row: (d) => both(heights(d), sideways(d)),
  title: (d) => both(fonts(d), [...looks(d), ...pads(d), ...heights(d)]),
};
function both(a, b) {
  return a.length && b.length ? [...a, ...b] : null;
}

/** The selectors of a rule with nested `&` resolved. */
function selectorsOf(rule) {
  let up = rule.parent;
  while (up && up.type !== 'rule') up = up.parent;
  return up ? selectorsOf(up).flatMap((p) => rule.selectors.map((s) => (s.includes('&') ? s.replaceAll('&', p) : `${p} ${s}`))) : rule.selectors;
}

/** The subject compound of a selector without :global()/:local() wrappers; null for a pseudo-element. */
function subject(sel) {
  let s = sel;
  for (let prev = ''; prev !== s; ) {
    prev = s;
    s = s.replace(/:(global|local)\(([^()]*)\)/g, '$2');
  }
  for (let prev = ''; prev !== s; ) {
    prev = s;
    s = s.replace(/:(not|has)\([^()]*\)/g, '');
  }
  const parts = s.trim().split(/\s*[>+~]\s*|\s+/).filter(Boolean);
  const last = parts.at(-1) ?? '';
  return last.includes('::') || /:(before|after)\b/.test(last) ? null : last;
}

const words = (name) => name.split(/(?=[A-Z])|[-_]/).map((w) => w.toLowerCase());

/** The part a selector's subject names, with the class it read it from. */
function partOf(sel) {
  const subj = subject(sel);
  if (!subj) return null;
  const classes = [...subj.matchAll(/\.([A-Za-z_][\w-]*)/g)].map((m) => m[1]);
  for (const cls of classes.reverse()) {
    for (const w of words(cls).reverse()) {
      const kind = Object.keys(WORDS).find((k) => WORDS[k].includes(w));
      if (kind) return { kind, by: `.${cls}` };
    }
  }
  if (/^button\b/.test(subj)) return { kind: 'button', by: 'button' };
  return null;
}

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.name.endsWith('.css')) yield p;
  }
}

const web = fileURLToPath(new URL('..', import.meta.url));
const listed = new Set(JSON.parse(readFileSync(new URL('./check-shared-parts.exceptions.json', import.meta.url), 'utf8')).map((x) => `${x.file}\n${x.selector}`));
let drawn = 0;
let excepted = 0;
for (const dir of DIRS) {
  for (const path of walk(join(web, 'src', dir))) {
    const file = relative(web, path).split('\\').join('/');
    postcss.parse(readFileSync(path, 'utf8')).walkRules((rule) => {
      if (/keyframes$/.test(rule.parent.name)) return;
      const decls = rule.nodes.filter((n) => n.type === 'decl');
      for (const selector of selectorsOf(rule)) {
        const part = partOf(selector);
        const basis = part && DRAWS[part.kind](decls);
        if (!basis) continue;
        if (listed.has(`${file}\n${selector}`)) excepted += 1;
        else {
          drawn += 1;
          console.log(`  ${file}:${rule.source.start.line}  ${selector}  [${part.kind}] ${part.by}: ${[...new Set(basis.map(String))].join('; ')}\n      → ${FIX[part.kind]}`);
        }
        break;
      }
    });
  }
}
console.log(`CHECK-PARTS ${drawn} drawn part(s), ${excepted} on the exception list${drawn ? ' fail' : ''}`);
process.exit(drawn ? 1 : 0);
