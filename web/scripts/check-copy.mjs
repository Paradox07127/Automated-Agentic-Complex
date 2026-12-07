// Lists banned on-screen strings (dev notes, issue numbers, `//`, bilingual labels) as file:line; exits 1 on any hit.
// On-screen = string literals and JSX text in .ts/.tsx, and `content:` values in .css; comments are skipped.
// Decoration strings (`//`, APPROVAL, NOW) pass inside an aria-hidden element.
// Visible wording that has been replaced, anywhere under src/, fails it too. The display text in protocol/i18n is checked
// alike: zh-Hans by every rule, en and ja by the language-neutral ones. Under MIGRATED, a Chinese or Japanese string fails:
// its text belongs in protocol/i18n.
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dirs = ['src/pages', 'src/features', 'src/surfaces', 'src/ui', 'src/charts'];

export const RULES = [
  ['需新增', /需新增/],
  ['未核实', /未核实/],
  ['需要后端', /需要后端/],
  ['issue 编号', /(?<![\w&/-])#\d+(?![\w-])/],
  ['//', /(?<!:)\/\//],
  ['Needs you', /Needs you/i],
  ['APPROVAL', /\bAPPROVAL\b/],
  ['Delivery //', /Delivery\s*\/\//],
  ['PlanNN', /\bPlan\s?(\d|\$\{|\{|$)/],
  ['ROLE', /\bROLE\b/],
  ['NOW', /\bNOW\b/],
  ['内部字段名', /\b(policy_epoch|t_wall|duration_ms|lean_edge|conversation_id)\b/],
  ['暂无', /暂无/],
  ['数据停在 —', /数据停在\s*[—–-]/],
  // Meta items are split by ` │ `; a `·` inside a Chinese phrase (免打扰·安静) has no space beside it.
  ['· 分隔', /\s·|·\s/],
];

/** The rules that hold in every language. */
const NEUTRAL = new Set(['issue 编号', '//', 'Delivery //', 'PlanNN', '内部字段名', '· 分隔']);

/** Source (relative to web/) whose on-screen text has moved to protocol/i18n. */
export const MIGRATED = [
  '../app/electron/src/main/menus',
  '../app/electron/src/common/settings.ts',
  'src/shell',
  'src/data',
  'src/domain',
  'src/ui/ErrorNotice.tsx',
  // src/bridge but its fake/, which is demo data.
  ...['adopt.ts', 'agentd-routes.generated.ts', 'agentd.ts', 'appInfo.ts', 'avatar.ts', 'avatarDetails.ts', 'camera.ts', 'character.ts', 'clock.ts',
    'components.ts', 'computerUse.ts', 'desktop.ts', 'index.ts', 'logs.ts', 'mmd.ts', 'modSettings.ts', 'motionChain.ts', 'motionGroups.ts',
    'motionOverrides.ts', 'onboarding.ts', 'permissions.ts', 'photo.ts', 'platformText.ts', 'protocol.ts', 'resize.ts', 'runtimeSnapshot.ts',
    'services.ts', 'settings.ts', 'stackCards.ts', 'traceEvents.ts'].map((f) => `src/bridge/${f}`),
  'src/ui/Banner.demos.tsx',
  'src/ui/Banner.module.css',
  'src/ui/Banner.tsx',
  'src/ui/Btn.demos.tsx',
  'src/ui/Btn.module.css',
  'src/ui/Btn.tsx',
  'src/ui/BtnDense.module.css',
  'src/ui/BtnHint.module.css',
  'src/ui/BtnPressed.module.css',
  'src/ui/Card.demos.tsx',
  'src/ui/Card.module.css',
  'src/ui/Card.tsx',
  'src/ui/CharacterArt.demos.tsx',
  'src/ui/CharacterArt.module.css',
  'src/ui/CharacterArt.tsx',
  'src/ui/CountBadge.demos.tsx',
  'src/ui/CountBadge.module.css',
  'src/ui/CountBadge.tsx',
  'src/ui/DevMark.demos.tsx',
  'src/ui/DevMark.module.css',
  'src/ui/DevMark.tsx',
  'src/ui/Dialog.demos.tsx',
  'src/ui/Dialog.module.css',
  'src/ui/Dialog.tsx',
  'src/ui/EffectTag.demos.tsx',
  'src/ui/EffectTag.module.css',
  'src/ui/EffectTag.tsx',
  'src/ui/Empty.demos.tsx',
  'src/ui/Empty.module.css',
  'src/ui/Empty.tsx',
  'src/ui/ErrBar.demos.tsx',
  'src/ui/ErrBar.module.css',
  'src/ui/ErrBar.tsx',
  'src/ui/ErrorNotice.module.css',
  'src/ui/Field.demos.tsx',
  'src/ui/Field.module.css',
  'src/ui/Field.tsx',
  'src/ui/FilterChips.demos.tsx',
  'src/ui/FilterChips.module.css',
  'src/ui/FilterChips.tsx',
  'src/ui/Fold.demos.tsx',
  'src/ui/Fold.module.css',
  'src/ui/Fold.tsx',
  'src/ui/Fraction.demos.tsx',
  'src/ui/Fraction.module.css',
  'src/ui/Fraction.tsx',
  'src/ui/Icon.demos.tsx',
  'src/ui/Icon.module.css',
  'src/ui/Icon.tsx',
  'src/ui/IconBtn.demos.tsx',
  'src/ui/IconBtn.module.css',
  'src/ui/IconBtn.tsx',
  'src/ui/InfoTip.demos.tsx',
  'src/ui/InfoTip.module.css',
  'src/ui/InfoTip.tsx',
  'src/ui/KV.demos.tsx',
  'src/ui/KV.module.css',
  'src/ui/KV.tsx',
  'src/ui/Kbd.demos.tsx',
  'src/ui/Kbd.module.css',
  'src/ui/Kbd.tsx',
  'src/ui/Menu.demos.tsx',
  'src/ui/Menu.module.css',
  'src/ui/Menu.tsx',
  'src/ui/Missing.demos.tsx',
  'src/ui/Missing.module.css',
  'src/ui/Missing.tsx',
  'src/ui/MoreLines.demos.tsx',
  'src/ui/MoreLines.module.css',
  'src/ui/MoreLines.tsx',
  'src/ui/NumberField.demos.tsx',
  'src/ui/NumberField.module.css',
  'src/ui/NumberField.tsx',
  'src/ui/OptionRow.demos.tsx',
  'src/ui/OptionRow.module.css',
  'src/ui/OptionRow.tsx',
  'src/ui/OrbitPad.demos.tsx',
  'src/ui/OrbitPad.module.css',
  'src/ui/OrbitPad.tsx',
  'src/ui/PageIssues.tsx',
  'src/ui/Paper.demos.tsx',
  'src/ui/Paper.module.css',
  'src/ui/Paper.tsx',
  'src/ui/Pill.demos.tsx',
  'src/ui/Pill.module.css',
  'src/ui/Pill.tsx',
  'src/ui/Plate.demos.tsx',
  'src/ui/Plate.module.css',
  'src/ui/Plate.tsx',
  'src/ui/PresetField.demos.tsx',
  'src/ui/PresetField.module.css',
  'src/ui/PresetField.tsx',
  'src/ui/RadioDot.demos.tsx',
  'src/ui/RadioDot.module.css',
  'src/ui/RadioDot.tsx',
  'src/ui/Receipt.demos.tsx',
  'src/ui/Receipt.module.css',
  'src/ui/Receipt.tsx',
  'src/ui/Region.demos.tsx',
  'src/ui/Region.module.css',
  'src/ui/Region.tsx',
  'src/ui/Row.demos.tsx',
  'src/ui/Row.module.css',
  'src/ui/Row.tsx',
  'src/ui/SRow.demos.tsx',
  'src/ui/SRow.module.css',
  'src/ui/SRow.tsx',
  'src/ui/SearchField.demos.tsx',
  'src/ui/SearchField.module.css',
  'src/ui/SearchField.tsx',
  'src/ui/SecHead.demos.tsx',
  'src/ui/SecHead.module.css',
  'src/ui/SecHead.tsx',
  'src/ui/Select.demos.tsx',
  'src/ui/Select.module.css',
  'src/ui/Select.tsx',
  'src/ui/Sheet.demos.tsx',
  'src/ui/Sheet.module.css',
  'src/ui/Sheet.tsx',
  'src/ui/Skel.demos.tsx',
  'src/ui/Skel.module.css',
  'src/ui/Skel.tsx',
  'src/ui/Slider.demos.tsx',
  'src/ui/Slider.module.css',
  'src/ui/Slider.tsx',
  'src/ui/Spinner.demos.tsx',
  'src/ui/Spinner.module.css',
  'src/ui/Spinner.tsx',
  'src/ui/StatusTag.demos.tsx',
  'src/ui/StatusTag.module.css',
  'src/ui/StatusTag.tsx',
  'src/ui/Switch.demos.tsx',
  'src/ui/Switch.module.css',
  'src/ui/Switch.tsx',
  'src/ui/Table.demos.tsx',
  'src/ui/Table.module.css',
  'src/ui/Table.tsx',
  'src/ui/Tabs.demos.tsx',
  'src/ui/Tabs.module.css',
  'src/ui/Tabs.tsx',
  'src/ui/TabsSteps.module.css',
  'src/ui/Tape.module.css',
  'src/ui/TextArea.demos.tsx',
  'src/ui/TextArea.tsx',
  'src/ui/TimeField.demos.tsx',
  'src/ui/TimeField.module.css',
  'src/ui/TimeField.tsx',
  'src/ui/Toast.demos.tsx',
  'src/ui/Toast.module.css',
  'src/ui/Toast.tsx',
  'src/ui/ToggleClip.ts',
  'src/ui/fieldParts.tsx',
  'src/ui/fx',
  'src/ui/iconPaths.ts',
  'src/ui/index.ts',
  'src/ui/overlay.ts',
  'src/ui/popup.ts',
  'src/ui/useControlled.ts',
  'src/ui/useRegion.ts',
  'src/ui/game',
  'src/charts',
  'src/features',
];

/** Key-cap tokens the shell and the page exchange, not text. */
const KEY_CAPS = /^右[⌥⌃]$/;
const CJK = /[\u3040-\u30ff\u3400-\u9fff]/;

/** Rules that let a string through when it sits in an aria-hidden element. */
export const DECOR = new Set(['//', 'APPROVAL', 'NOW']);

/** Replaced wording. Short words that also occur inside other words only match a whole string. */
export const OLD_WORDS = [
  ['看一下', /看一下/],
  ['就地输入', /就地输入/],
  ['交派任务', /交派任务/],
  ['派任务', /(?<!交)派任务/],
  ['交给角色', /交给角色/],
  ['需要你', /需要你/],
  ['等你', /等你/],
  ['正在进行', /正在进行/],
  ['今日报告', /今日报告/],
  ['你在做', /你在做/],
  ['她说', /她说/],
  ['情节', /情节/],
  ['节拍', /节拍/],
  ['干员', /干员/],
  // The character is not always female; on-screen text says 角色 or the character's name.
  ['她', /她/],
  ['调校', /调校/],
  ['在桌面播', /在桌面播/],
  ['关于你', /关于你/],
  ['她这样认识你', /她这样认识你/],
  ['待你确认', /待你确认/],
  ['你说的', /你说的/],
  ['说过', /^\s*说过\s*$/],
  ['看到', /^\s*看到\s*$/],
  ['对', /^\s*对\s*$/],
  ['改一下', /改一下/],
  ['不对', /^\s*不对\s*$/],
  ['别再猜这类', /别再猜这类/],
  ['忘记', /^\s*忘记\s*$/],
  ['别再提', /别再提/],
  ['记住了 N 条', /记住了\s*\S+\s*条/],
  ['用到 N 条记忆', /用到\s*\S+\s*条记忆/],
  ['不再看', /不再看/],
  ['删除这段', /删除这段/],
  ['回合', /回合/],
  ['她主动', /她主动/],
  ['拦下', /拦下/],
  ['退回', /(?<!已)退回/],
  ['看诊断', /(?<!查)看诊断/],
  ['去设置', /去设置/],
  ['看原句', /看原句/],
  ['待审批', /待审批/],
  ['执行工具', /^\s*执行工具(\s*$| [·│] )/],
  ['运行工具', /^\s*运行工具(\s*$| [·│] )/],
  ['等待审批', /等待审批/],
  ['只出字', /只出字/],
  ['看多细', /看多细/],
  ['名单外都读', /名单外都读/],
  ['只读名单里的', /只读名单里的/],
  ['派活', /派活/],
  ['外壳', /外壳/],
  ['热键', /热键/],
  ['在想', /在想/],
  ['在跑', /在跑/],
  ['在后台做', /在后台做/],
  ['没有新动静', /没有新动静/],
  ['回执不全', /回执不全/],
  ['没有回应', /没有回应/],
  ['这个版本还不支持', /这个版本还不支持/],
];

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

const HIDDEN_ATTR = /\saria-hidden(?:=(?:"true"|'true'|\{true\}))?(?=[\s/>])/;

/** [line, text, hidden] pieces of a TS/TSX file that can reach the screen; hidden marks text inside an aria-hidden element. */
export function tsPieces(src) {
  const out = [];
  let line = 1;
  let i = 0;
  // Set when JSX text stops at `{`: that brace opens a child expression, and text may follow its `}`.
  let childOpen = false;
  // Index of the closing tag of the outermost open aria-hidden element; everything before it is hidden.
  let hiddenUntil = -1;
  const n = src.length;
  const newlines = (s) => s.split('\n').length - 1;

  // Called at the `>` of an aria-hidden opening tag that starts at `open`: hides up to its matching closing tag.
  function hideElement(open) {
    const name = src.slice(open + 1).match(/^[A-Za-z][\w.$-]*/)?.[0];
    if (!name || src[i - 1] === '/') return;
    const tag = new RegExp(`<(/?)${name.replace(/[.$]/g, '\\$&')}(?=[\\s/>])`, 'g');
    tag.lastIndex = i;
    let depth = 1;
    for (let m = tag.exec(src); m; m = tag.exec(src)) {
      if (m[1]) depth -= 1;
      else if (!selfClosing(m.index)) depth += 1;
      if (depth === 0) {
        hiddenUntil = Math.max(hiddenUntil, m.index);
        return;
      }
    }
  }

  // Whether the tag starting at `at` ends in `/>`; a `>` after `=` belongs to an arrow function in an attribute.
  function selfClosing(at) {
    let k = src.indexOf('>', at);
    while (k > 0 && src[k - 1] === '=') k = src.indexOf('>', k + 1);
    return k > 0 && src[k - 1] === '/';
  }

  function quoted(q) {
    const start = line;
    const hidden = i < hiddenUntil;
    let s = '';
    i += 1;
    while (i < n && src[i] !== q && src[i] !== '\n') {
      if (src[i] === '\\') {
        s += src[i + 1] ?? '';
        i += 2;
        continue;
      }
      s += src[i];
      i += 1;
    }
    if (src[i] === q) i += 1;
    out.push([start, s, hidden]);
  }

  // `${…}` parts are scanned as code (their own strings still count) and stand in as `…` here.
  function template() {
    const start = line;
    const hidden = i < hiddenUntil;
    let s = '';
    i += 1;
    while (i < n && src[i] !== '`') {
      if (src[i] === '\\') {
        s += src[i + 1] ?? '';
        i += 2;
        continue;
      }
      if (src[i] === '$' && src[i + 1] === '{') {
        i += 2;
        code(true);
        s += '…';
        continue;
      }
      if (src[i] === '\n') line += 1;
      s += src[i];
      i += 1;
    }
    i += 1;
    out.push([start, s, hidden]);
  }

  // JSX text: between a tag's `>` or a child expression's `}` and the next `<` or `{`; text with quotes is left to the code scan.
  function jsxText() {
    // A `>` whose `<` follows an identifier closes a type argument (`Promise<void> {`), not a tag.
    const open = src[i] === '>' ? src.lastIndexOf('<', i - 1) : -1;
    if (open > 0 && /[\w$]/.test(src[open - 1])) return false;
    if (open >= 0 && HIDDEN_ATTR.test(src.slice(open, i + 1))) hideElement(open);
    let j = i + 1;
    while (j < n && !'<{}>;='.includes(src[j])) j += 1;
    const t = src.slice(i + 1, j);
    if (!(src[j] === '<' || src[j] === '{') || /['"`]/.test(t)) return false;
    childOpen = src[j] === '{';
    if (!/\S/.test(t)) return false;
    out.push([line + newlines(t.match(/^\s*/)[0]), t, i < hiddenUntil]);
    line += newlines(t);
    i = j;
    return true;
  }

  // Scans code; inside a template expression it returns after the closing `}`.
  function code(inExpr) {
    let depth = 0;
    const children = [];
    while (i < n) {
      const c = src[i];
      const next = src[i + 1];
      if (c === '/' && next === '/') {
        while (i < n && src[i] !== '\n') i += 1;
        continue;
      }
      if (c === '/' && next === '*') {
        const end = src.indexOf('*/', i + 2);
        const stop = end < 0 ? n : end + 2;
        line += newlines(src.slice(i, stop));
        i = stop;
        continue;
      }
      if (c === "'" || c === '"') {
        quoted(c);
        continue;
      }
      if (c === '`') {
        template();
        continue;
      }
      if (c === '>' && src[i - 1] !== '=' && jsxText()) continue;
      if (c === '{') {
        depth += 1;
        children.push(childOpen);
        childOpen = false;
      }
      if (c === '}') {
        if (inExpr && depth === 0) {
          i += 1;
          return;
        }
        depth -= 1;
        if (children.pop() && jsxText()) continue;
      }
      if (c === '\n') line += 1;
      i += 1;
    }
  }

  code(false);
  return out;
}

/** [line, text] of every CSS `content:` value. */
export function cssPieces(src) {
  const out = [];
  src.split('\n').forEach((l, k) => {
    const m = l.match(/content:\s*(.+?);?\s*$/);
    if (m) out.push([k + 1, m[1]]);
  });
  return out;
}

/** `line  [rules]  text` for each on-screen piece of one source file that breaks a rule. */
export function copyHits(file, src) {
  let pieces;
  if (/\.tsx?$/.test(file)) pieces = tsPieces(src);
  else if (file.endsWith('.css')) pieces = cssPieces(src);
  else return [];
  const out = [];
  for (const [line, text, hidden] of pieces) {
    const broken = RULES.filter(([name, re]) => re.test(text) && !(hidden && DECOR.has(name))).map(([name]) => name);
    if (broken.length > 0) out.push(`${line}  [${broken.join(', ')}]  ${text.trim().replace(/\s+/g, ' ').slice(0, 80)}`);
  }
  return out;
}

/** Files of character-authored text (lines in the character's voice) that may call a third person 她. */
export const CHARACTER_TEXT = ['src/mock/fixtures/chatDemo.ts'];

/** `line  [old words]  text` for each visible TS/TSX string that still uses replaced wording. */
export function oldWordHits(file, src) {
  if (!/\.tsx?$/.test(file)) return [];
  const voiced = CHARACTER_TEXT.some((f) => file.split('\\').join('/').endsWith(f));
  const words = voiced ? OLD_WORDS.filter(([name]) => name !== '她') : OLD_WORDS;
  const out = [];
  for (const [line, text] of tsPieces(src)) {
    const old = words.filter(([, re]) => re.test(text)).map(([name]) => name);
    if (old.length > 0) out.push(`${line}  [${old.join(', ')}]  ${text.trim().replace(/\s+/g, ' ').slice(0, 80)}`);
  }
  return out;
}

// A `title=` whose value is the literal, bare or as a ternary branch; a `??` fallback (a disabled control's reason) passes.
const UNSUPPORTED_TITLE = /\btitle=(?:(["'])后台暂不提供\1|\{[^{}]*?(?:[^?]\?|:)\s*(["'])后台暂不提供\2[^{}]*\})/g;

/** `line  [title 后台暂不提供]  attribute` for each such title in a TSX file; the field shows <Missing why="unsupported" /> instead. */
export function titleHits(file, src) {
  if (!file.endsWith('.tsx')) return [];
  return [...src.matchAll(UNSUPPORTED_TITLE)].map((m) => `${src.slice(0, m.index).split('\n').length}  [title 后台暂不提供]  ${m[0].replace(/\s+/g, ' ')}`);
}

/** `line  [中文字面量]  text` for each Chinese or Japanese string a TS/TSX file can show. */
export function cjkHits(file, src) {
  if (!/\.tsx?$/.test(file)) return [];
  if (/\.demos\.tsx?$/.test(file)) return [];
  return tsPieces(src).filter(([, text]) => CJK.test(text) && !KEY_CAPS.test(text.trim()))
    .map(([line, text]) => `${line}  [中文字面量]  ${text.trim().replace(/\s+/g, ' ').slice(0, 80)}`);
}

/** `key  [rules]  text` for each value of one protocol/i18n table that breaks a rule of its language. */
export function resourceHits(lng, table) {
  const rules = lng === 'zh-Hans' ? [...RULES, ...OLD_WORDS] : RULES.filter(([name]) => NEUTRAL.has(name));
  const out = [];
  const visit = (node, key) => {
    if (typeof node === 'string') {
      const broken = rules.filter(([, re]) => re.test(node)).map(([name]) => name);
      if (broken.length > 0) out.push(`${key}  [${broken.join(', ')}]  ${node.slice(0, 80)}`);
    } else for (const [k, v] of Object.entries(node)) visit(v, key ? `${key}.${k}` : k);
  };
  visit(table, '');
  return out;
}

/** Checks web/ at `root` and protocol/i18n beside it, and `migrated` (relative to `root`); prints the hits and returns the exit
 *  code. */
export function run(root, migrated = MIGRATED) {
  // One entry per file:line and text, naming every rule it breaks.
  const hits = new Set();
  for (const d of dirs) {
    for (const file of walk(join(root, d))) {
      const rel = relative(root, file).split('\\').join('/');
      const src = readFileSync(file, 'utf8');
      for (const h of [...copyHits(file, src), ...titleHits(file, src)]) hits.add(`${rel}:${h}`);
    }
  }

  const i18n = join(root, '../protocol/i18n');
  for (const lng of readdirSync(i18n, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
    for (const file of walk(join(i18n, lng))) {
      for (const h of resourceHits(lng, JSON.parse(readFileSync(file, 'utf8')))) hits.add(`protocol/i18n/${lng}/${file.split(/[\\/]/).pop()}:${h}`);
    }
  }
  for (const m of migrated) {
    const at = join(root, m);
    for (const file of statSync(at).isDirectory() ? walk(at) : [at]) {
      for (const h of cjkHits(file, readFileSync(file, 'utf8'))) hits.add(`${relative(root, file).split('\\').join('/')}:${h}`);
    }
  }

  const old = [];
  for (const file of walk(join(root, 'src'))) {
    const rel = relative(root, file).split('\\').join('/');
    for (const h of oldWordHits(file, readFileSync(file, 'utf8'))) old.push(`${rel}:${h}`);
  }

  if (old.length > 0) {
    console.error(`COPY FAIL: ${old.length} string(s) use wording replaced by 53 §1`);
    for (const h of old) console.error(`  ${h}`);
  }
  if (hits.size > 0) {
    console.error(`COPY FAIL: ${hits.size} hit(s)`);
    for (const h of hits) console.error(`  ${h}`);
  }
  if (old.length > 0 || hits.size > 0) return 1;
  console.log('COPY PASS: no banned on-screen strings');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exit(run(fileURLToPath(new URL('..', import.meta.url))));
}
