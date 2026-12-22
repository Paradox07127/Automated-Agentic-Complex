// Lists page stylesheets that draw a shared part themselves (a key, a row, a dialog, tabs, a title, a tag, a card) instead of
// using src/ui, and counts hard-coded px in padding, gap and margin. Prints counts and the first 20 of each kind;
// `--json <path>` writes everything; `--strict` exits 1 on any drawn part, else the exit is 0. A rule listed (file + selector)
// in check-shared-parts.exceptions.json, which no shared part can draw without changing its colour or shape, is not counted.
// A rule draws a part when the class names of its subject (the last compound of a selector, ::before/::after skipped) hold
// one of the part's WORDS (camelCase split, read right to left, so `cardHead` is a title) and it sets what the part's test
// in DRAWS asks for. A subject with no such word that is a `button` element is a key.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

/** Report class: 1 keys, 2 rows, 3 dialogs, tabs, titles, tags and cards. */
const CLASS = { button: 1, row: 2, dialog: 3, tab: 3, title: 3, tag: 3, card: 3 };

/** What to use instead. */
const FIX = {
  button: '用 ui/Btn（variant=primary|secondary|ghost|danger|text|link|dark，size=…）、ui/IconBtn 或 ui/game 的按键代替自绘按键',
  row: '用 ui/SRow（窄列放进 SRowCompactScope）、ui/Row 或 ui/game 的行部件代替自绘行',
  dialog: '用 ui/Dialog、ui/Sheet 或 ui/game/Pop 代替自绘对话框',
  tab: '用 ui/Tabs、ui/game/GameTabs 或 ui/game/WikiTabs 代替自绘页签',
  title: '用 ui/SecHead、ui/game/PanelHead 或 ui/game/MissionHead 代替自绘标题',
  tag: '用 ui/StatusTag、ui/Pill、ui/EffectTag 或 ui/game/TechTag 代替自绘标签',
  card: '用 ui/Card、ui/Paper 或 ui/game/GameFrame 代替自绘卡片',
};

/**
 * Shared parts by use, checked by hand against each file's own description; the script only checks that the files exist.
 * Rows that only lay out values (StatusRow's lamp strip) and menus (RowMenu) are left out; PkgRow is a title band.
 */
const SHARED = {
  row: ['SRow', 'Row', 'OptionRow', 'KV', 'game/ClipRow', 'game/DarkRow', 'game/DeviceRow', 'game/DocRow', 'game/ExpandRow', 'game/MailRow', 'game/PalRow', 'game/ParamRow', 'game/PhraseRow', 'game/SideKV'],
  gameKey: ['game/ChainKey', 'game/CloseKey', 'game/CornerKey', 'game/FieldKey', 'game/MoreKey', 'game/RoundKey', 'game/WatchKey', 'game/YellowKey'],
  key: ['Btn', 'IconBtn'],
  title: ['SecHead', 'game/PanelHead', 'game/MissionHead', 'game/SnsHead', 'game/PkgRow'],
  tab: ['Tabs', 'game/GameTabs', 'game/WikiTabs'],
  dialog: ['Dialog', 'game/Pop'],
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

/** Rules of a stylesheet: { selectors, line, decls: [{ prop, value, line }] }; nested `&` rules are resolved. */
export function parseCss(text) {
  const src = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  const starts = [0];
  for (let k = 0; k < src.length; k += 1) if (src[k] === '\n') starts.push(k + 1);
  const lineOf = (pos) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const rules = [];
  let i = 0;
  const firstChar = (from, to) => {
    let k = from;
    while (k < to && /\s/.test(src[k])) k += 1;
    return k;
  };
  const splitTop = (s) => {
    const out = [];
    let depth = 0;
    let cur = '';
    for (const c of s) {
      if (c === '(') depth += 1;
      else if (c === ')') depth -= 1;
      if (c === ',' && depth === 0) {
        out.push(cur.trim());
        cur = '';
      } else cur += c;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };
  const resolve = (parents, own) =>
    parents.length === 0 ? own : parents.flatMap((p) => own.map((s) => (s.includes('&') ? s.split('&').join(p) : `${p} ${s}`)));
  /** Reads a block body from i up to its closing brace; returns its declarations. */
  function block(parents, keep) {
    const decls = [];
    let start = i;
    let depth = 0;
    let quote = null;
    const decl = (from, to) => {
      const at = firstChar(from, to);
      const body = src.slice(at, to).trim();
      const colon = body.indexOf(':');
      if (!body || body.startsWith('@') || colon < 0) return;
      decls.push({ prop: body.slice(0, colon).trim().toLowerCase(), value: body.slice(colon + 1).trim(), line: lineOf(at) });
    };
    while (i < src.length) {
      const c = src[i];
      if (quote) {
        if (c === '\\') i += 1;
        else if (c === quote) quote = null;
        i += 1;
        continue;
      }
      if (c === '"' || c === "'") quote = c;
      else if (c === '(') depth += 1;
      else if (c === ')') depth -= 1;
      else if (depth === 0 && c === ';') {
        decl(start, i);
        start = i + 1;
      } else if (depth === 0 && c === '{') {
        const at = firstChar(start, i);
        const prelude = src.slice(at, i).trim();
        i += 1;
        const name = /^@([\w-]+)/.exec(prelude)?.[1];
        if (name) {
          const group = ['media', 'supports', 'container', 'layer', 'scope', 'document', 'starting-style'].includes(name);
          const inner = block(parents, keep && group);
          if (keep && group && parents.length && inner.length) rules.push({ selectors: parents, line: lineOf(at), decls: inner });
        } else {
          const selectors = resolve(parents, splitTop(prelude));
          const line = lineOf(at);
          const inner = block(selectors, keep);
          if (keep) rules.push({ selectors, line, decls: inner });
        }
        start = i;
        continue;
      } else if (depth === 0 && c === '}') {
        decl(start, i);
        i += 1;
        return decls;
      }
      i += 1;
    }
    decl(start, i);
    return decls;
  }
  block([], true);
  return rules.sort((a, b) => a.line - b.line);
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

/** Declarations whose value has a px length other than 0 and 1 outside var(). */
function fixedPx(decls, test) {
  return decls.filter((d) => {
    if (!test(d.prop)) return false;
    let v = d.value;
    for (let prev = ''; prev !== v; ) {
      prev = v;
      v = v.replace(/var\([^()]*\)/g, '');
    }
    return [...v.matchAll(/(?<![\w.#-])(\d*\.?\d+)px\b/g)].some((m) => Number(m[1]) !== 0 && Number(m[1]) !== 1);
  });
}

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.name.endsWith('.css')) yield p;
  }
}

/** Checks the stylesheets under `srcDir`'s page directories and lists the shared parts by use. */
export function run(srcDir, exceptions = []) {
  const root = dirname(srcDir);
  const drawn = [];
  const excepted = [];
  const listed = new Set(exceptions.map((x) => `${x.file}\n${x.selector}`));
  const padding = { total: 0, byFile: {}, items: [] };
  const gap = { total: 0, items: [] };
  const margin = { total: 0, items: [] };
  let files = 0;
  for (const d of DIRS) {
    if (!existsSync(join(srcDir, d))) continue;
    for (const path of walk(join(srcDir, d))) {
      files += 1;
      const file = relative(root, path).split('\\').join('/');
      for (const rule of parseCss(readFileSync(path, 'utf8'))) {
        for (const sel of rule.selectors) {
          const part = partOf(sel);
          const basis = part && DRAWS[part.kind](rule.decls);
          if (!basis) continue;
          (listed.has(`${file}\n${sel}`) ? excepted : drawn).push({ file, line: rule.line, selector: sel, kind: part.kind, class: CLASS[part.kind], basis: `${part.by}: ${[...new Set(basis.map((x) => `${x.prop}: ${x.value}`))].join('; ')}`, fix: FIX[part.kind] });
          break;
        }
        for (const x of fixedPx(rule.decls, (p) => /^padding(-|$)/.test(p))) {
          padding.total += 1;
          padding.byFile[file] = (padding.byFile[file] ?? 0) + 1;
          padding.items.push(`${file}:${x.line}  ${x.prop}: ${x.value}`);
        }
        for (const x of fixedPx(rule.decls, (p) => p === 'gap' || p === 'row-gap' || p === 'column-gap')) {
          gap.total += 1;
          gap.items.push(`${file}:${x.line}  ${x.prop}: ${x.value}`);
        }
        for (const x of fixedPx(rule.decls, (p) => /^margin(-|$)/.test(p))) {
          margin.total += 1;
          margin.items.push(`${file}:${x.line}  ${x.prop}: ${x.value}`);
        }
      }
    }
  }
  const shared = Object.fromEntries(
    Object.entries(SHARED).map(([use, names]) => [use, names.map((n) => ({ name: n, file: `src/ui/${n}.tsx`, exists: existsSync(join(srcDir, 'ui', `${n}.tsx`)) }))]),
  );
  const byClass = { 1: 0, 2: 0, 3: 0 };
  const byKind = Object.fromEntries(Object.keys(WORDS).map((k) => [k, 0]));
  for (const x of drawn) {
    byClass[x.class] += 1;
    byKind[x.kind] += 1;
  }
  const filesWith = (c) => new Set(drawn.filter((x) => c == null || x.class === c).map((x) => x.file)).size;
  return {
    files,
    drawn,
    excepted,
    summary: { byClass, byKind, files: { any: filesWith(), 1: filesWith(1), 2: filesWith(2), 3: filesWith(3) } },
    padding,
    gap,
    margin,
    shared,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const jsonAt = args.indexOf('--json');
  const strict = args.includes('--strict');
  const exceptions = JSON.parse(readFileSync(new URL('./check-shared-parts.exceptions.json', import.meta.url), 'utf8'));
  const r = run(fileURLToPath(new URL('../src', import.meta.url)), exceptions);
  const names = { 1: '1 自绘按键', 2: '2 自绘行', 3: '3 自绘对话框/页签/标题/标签/卡片' };
  for (const c of [1, 2, 3]) {
    const list = r.drawn.filter((x) => x.class === c);
    console.log(`\n${names[c]}: ${list.length} 条，${r.summary.files[c]} 个文件`);
    for (const x of list.slice(0, 20)) console.log(`  ${x.file}:${x.line}  ${x.selector}  [${x.kind}] ${x.basis}\n      → ${x.fix}`);
  }
  console.log(`\n写死像素的 padding: ${r.padding.total} 处，${Object.keys(r.padding.byFile).length} 个文件；gap: ${r.gap.total}；margin: ${r.margin.total}（改用 var(--ef-sp-*) 或部件自带的间距）`);
  for (const [f, n] of Object.entries(r.padding.byFile).sort((a, b) => b[1] - a[1]).slice(0, 20)) console.log(`  ${n}  ${f}`);
  console.log('\n同一用途的实现（src/ui）:');
  for (const [use, list] of Object.entries(r.shared)) {
    console.log(`  ${use} ${list.length}: ${list.map((x) => x.name + (x.exists ? '' : ' (缺失：更新 SHARED 表)')).join(', ')}`);
  }
  if (jsonAt >= 0 && args[jsonAt + 1]) {
    mkdirSync(dirname(args[jsonAt + 1]), { recursive: true });
    writeFileSync(args[jsonAt + 1], JSON.stringify(r, null, 1), 'utf8');
  }
  const n = r.summary.byClass[1] + r.summary.byClass[2] + r.summary.byClass[3];
  console.log(`\nCHECK-PARTS ${n} drawn part(s) in ${r.summary.files.any} of ${r.files} file(s), ${r.excepted.length} on the exception list${strict && n > 0 ? ' fail' : ''}`);
  process.exit(strict && n > 0 ? 1 : 0);
}
