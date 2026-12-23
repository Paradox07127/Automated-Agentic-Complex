import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Btn } from '../../src/ui/Btn';
import { Pill } from '../../src/ui/Pill';
import { MailRow, PanelHead, PkgRow, RowMenu } from '../../src/ui/game';

afterEach(cleanup);

// The shared parts' colours, read from their CSS modules and design/tokens.css: each text against what it is drawn on.

type Theme = 'dark' | 'light';
type Rgba = [number, number, number, number];
type Rule = { selectors: string[]; decls: Record<string, string> };

const read = (file: string) => readFileSync(join(process.cwd(), 'src', file), 'utf8');

/** Top-level rules only; at-rule blocks are skipped. */
function rules(css: string): Rule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: Rule[] = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('{', i);
    if (open < 0) break;
    let depth = 1;
    let j = open + 1;
    while (depth > 0 && j < text.length) {
      if (text[j] === '{') depth++;
      else if (text[j] === '}') depth--;
      j++;
    }
    const head = text.slice(i, open).trim();
    if (!head.startsWith('@')) {
      const decls: Record<string, string> = {};
      for (const d of text.slice(open + 1, j - 1).split(';')) {
        const at = d.indexOf(':');
        if (at > 0) decls[d.slice(0, at).trim()] = d.slice(at + 1).trim();
      }
      out.push({ selectors: split(head).map(norm), decls });
    }
    i = j;
  }
  return out;
}

const norm = (s: string) => s.replace(/\s+/g, ' ').replace(/"/g, "'").trim();

/** Splits at commas outside parentheses. */
function split(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') depth--;
    else if (s[i] === ',' && depth === 0) {
      out.push(s.slice(from, i).trim());
      from = i + 1;
    }
  }
  out.push(s.slice(from).trim());
  return out;
}

const TOKENS = rules(read('design/tokens.css'));

function tokens(theme: Theme): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of TOKENS) if (r.selectors.includes(':root') || r.selectors.includes(`[data-theme='${theme}']`)) Object.assign(out, r.decls);
  return out;
}

/** The declarations an element matching each selector in turn gets in the theme: the plain rule, then the theme's. */
function style(file: string, theme: Theme, selectors: string[]): Record<string, string> {
  const all = rules(read(file));
  const out: Record<string, string> = {};
  for (const sel of selectors) {
    for (const want of [norm(sel), norm(`:global([data-theme='${theme}']) ${sel}`)]) {
      for (const r of all) if (r.selectors.includes(want)) Object.assign(out, r.decls);
    }
  }
  return out;
}

function resolve(value: string, vars: Record<string, string>): string {
  const at = value.indexOf('var(');
  if (at < 0) return value;
  let depth = 0;
  let end = at + 3;
  for (; end < value.length; end++) {
    if (value[end] === '(') depth++;
    else if (value[end] === ')' && --depth === 0) break;
  }
  const [name = '', ...rest] = split(value.slice(at + 4, end));
  const got = vars[name] ?? (rest.length ? rest.join(',') : undefined);
  if (got === undefined) throw new Error(`${name} is not defined`);
  return resolve(value.slice(0, at) + resolve(got, vars) + value.slice(end + 1), vars);
}

function color(value: string): Rgba {
  const v = value.trim();
  if (v === 'transparent') return [0, 0, 0, 0];
  if (v.startsWith('#')) {
    const h = v.length === 4 ? [...v.slice(1)].map((c) => c + c).join('') : v.slice(1);
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
  }
  const fn = /^(rgba?|color-mix)\((.*)\)$/.exec(v);
  if (fn?.[1] === 'color-mix') {
    const [, a = '', b = ''] = split(fn[2]!);
    const part = (s: string) => {
      const m = /^(.*?)\s+([\d.]+)%$/.exec(s);
      return m ? { c: color(m[1]!), p: Number(m[2]) / 100 } : { c: color(s), p: undefined };
    };
    const x = part(a);
    const y = part(b);
    const p = x.p ?? 1 - (y.p ?? 0.5);
    const alpha = x.c[3] * p + y.c[3] * (1 - p);
    const ch = (k: number) => (alpha ? (x.c[k]! * x.c[3] * p + y.c[k]! * y.c[3] * (1 - p)) / alpha : 0);
    return [ch(0), ch(1), ch(2), alpha];
  }
  if (fn) {
    const n = fn[2]!.split(/[\s,/]+/).filter(Boolean);
    const a = n[3] === undefined ? 1 : n[3].endsWith('%') ? Number(n[3].slice(0, -1)) / 100 : Number(n[3]);
    return [Number(n[0]), Number(n[1]), Number(n[2]), a];
  }
  throw new Error(`not a colour: ${v}`);
}

/** fg painted over an opaque bg, at the given extra opacity. */
const over = (fg: Rgba, bg: Rgba, opacity = 1): Rgba => {
  const a = fg[3] * opacity;
  return [0, 1, 2].map((k) => fg[k]! * a + bg[k]! * (1 - a)).concat(1) as Rgba;
};

function luminance(c: Rgba): number {
  const [r = 0, g = 0, b = 0] = c.slice(0, 3).map((x) => x / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const paint = (value: string | undefined, vars: Record<string, string>) => color(resolve(value ?? 'transparent', vars));
const page = (theme: Theme) => color(tokens(theme)['--ef-base']!);

describe('JumpChips', () => {
  const file = 'ui/game/JumpChips.module.css';

  it('dark theme draws the chips as FilterChips do: legible ink on a dark capsule, the current one yellow', () => {
    const vars = tokens('dark');
    const rest = style(file, 'dark', ['.chips > button']);
    const chip = over(paint(rest.background, vars), page('dark'));
    expect(contrast(over(paint(rest.color, vars), chip), chip)).toBeGreaterThanOrEqual(4.5);
    const on = style(file, 'dark', ['.chips > button', ".chips > button[aria-pressed='true']"]);
    expect(resolve(on.background!, vars)).toBe(vars['--ef-accent']);
    expect(resolve(on.color!, vars)).toBe(vars['--ef-on-accent']);
  });

  it('in its own light scope (training room, dance page) the dark app theme leaves the light look', () => {
    const all = rules(read(file));
    const vars = tokens('light');
    for (const state of [[], [".chips > button:hover:not([aria-pressed='true'])"], [".chips > button[aria-pressed='true']"]]) {
      const sels = ['.chips > button', ...state];
      const got: Record<string, string> = {};
      for (const sel of sels) {
        for (const want of [sel, `:global([data-theme='dark']) ${sel}`, `:global([data-theme='dark'] [data-theme='light']) ${sel}`]) {
          for (const r of all) if (r.selectors.includes(norm(want))) Object.assign(got, r.decls);
        }
      }
      const light = style(file, 'light', sels);
      for (const prop of ['background', 'color', 'box-shadow']) expect(resolve(got[prop]!, vars), `${state.join()} ${prop}`).toBe(resolve(light[prop]!, vars));
    }
  });
});

describe('AlertTip', () => {
  it('light theme: the ! is dark on a yellow disc', () => {
    const file = 'ui/game/AlertTip.module.css';
    const vars = { ...tokens('light'), ...style(file, 'light', ['.alert']) };
    const pill = over(paint(vars.background, vars), page('light'));
    const ex = style(file, 'light', ['.ex']);
    const disc = over(paint(ex.background, vars), pill);
    expect(resolve(ex.background!, vars)).toBe(vars['--ef-g-yellow']);
    expect(contrast(over(paint(ex.color, vars), disc), disc)).toBeGreaterThanOrEqual(4.5);
  });
});

describe('PalRow', () => {
  it('a disabled row is faded as a whole, not only its title', () => {
    const file = 'ui/game/PalRow.module.css';
    expect(Number(style(file, 'light', ['.row']).opacity ?? 1)).toBe(1);
    expect(Number(style(file, 'light', ['.row', ".row[aria-disabled='true']"]).opacity ?? 1)).toBeLessThan(1);
  });
});

describe('MailRow', () => {
  const props = { kind: '约定', title: '周报按项目分组', sub: '已确认记住', selected: false, onPress: () => undefined };

  it('a busy row shows a spinning mark; a row at rest does not', () => {
    const { container, rerender } = render(<MailRow {...props} busy />);
    expect(container.querySelector('svg[data-shape="ring"]')).not.toBeNull();
    rerender(<MailRow {...props} />);
    expect(container.querySelector('svg[data-shape="ring"]')).toBeNull();
  });

  it.each(['dark', 'light'] as const)('%s theme: the second line reads at 4.5:1, at rest and busy', (theme) => {
    const file = 'ui/game/MailRow.module.css';
    const vars = tokens(theme);
    for (const state of [['.row > button'], ['.row > button', '.row[data-busy] > button']]) {
      const btn = style(file, theme, state);
      const o = Number(btn.opacity ?? 1);
      const bg = over(paint(btn.background, vars), page(theme), o);
      const ink = over(over(paint(style(file, theme, ['.tx small']).color, vars), over(paint(btn.background, vars), page(theme))), page(theme), o);
      expect(contrast(ink, bg), state.join(' ')).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('Fold, DeviceRow, PkgRow, PanelHead ink', () => {
  it.each(['dark', 'light'] as const)('%s theme: Fold count and summary read at 4.5:1 on the grey band', (theme) => {
    const file = 'ui/Fold.module.css';
    const vars = tokens(theme);
    const band = over(paint(style(file, theme, ['.line']).background, vars), page(theme));
    for (const part of ['.count', '.summary']) expect(contrast(over(paint(style(file, theme, [part]).color, vars), band), band), part).toBeGreaterThanOrEqual(4.5);
  });

  it('light theme: a compact Fold row keeps its count and summary legible on the light plate', () => {
    const file = 'ui/Fold.module.css';
    const vars = tokens('light');
    const plate = over(paint(style(file, 'light', ['.line', '.fold[data-compact] .line']).background, vars), page('light'));
    for (const part of ['.count', '.summary']) {
      const ink = over(paint(style(file, 'light', [part, `.fold[data-compact] ${part}`]).color, vars), plate);
      expect(contrast(ink, plate), part).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(['dark', 'light'] as const)('%s theme: DeviceRow empty read block caption reads at 4.5:1', (theme) => {
    const file = 'ui/game/DeviceRow.module.css';
    const vars = { ...tokens(theme), ...style(file, theme, ['.row']) };
    const block = over(paint(vars['--dv-read'], vars), page(theme));
    const micro = style(file, theme, ['.reads', ".reads > [data-stub='MicroLabel']"]);
    const opacity = Number(micro.opacity ?? style('ui/game/Marks.module.css', theme, ['.micro']).opacity ?? 1);
    expect(contrast(over(paint(micro.color, vars), block, opacity), block)).toBeGreaterThanOrEqual(4.5);
  });

  it('PkgRow tags sit on the dark row, so they take the dark theme', () => {
    render(<ul><PkgRow name="祀" version="1.2.105" size="411 MB" tags={<Pill tone="neutral">在桌面</Pill>} /></ul>);
    expect(screen.getByText('在桌面').closest('[data-theme]')?.getAttribute('data-theme')).toBe('dark');
  });

  it('PanelHead right slot takes the dark theme on its dark bar, and the page theme on the plateless line look', () => {
    const right = <Btn variant="text" size="sm">全部</Btn>;
    const { rerender } = render(<PanelHead title="各类用时" right={right} />);
    expect(screen.getByRole('button', { name: '全部' }).closest('[data-theme]')?.getAttribute('data-theme')).toBe('dark');
    rerender(<PanelHead look="bar" title="各类用时" right={right} />);
    expect(screen.getByRole('button', { name: '全部' }).closest('[data-theme]')?.getAttribute('data-theme')).toBe('dark');
    rerender(<PanelHead look="line" title="各类用时" right={right} />);
    expect(screen.getByRole('button', { name: '全部' }).closest('[data-theme]')).toBeNull();
  });
});

describe('RowMenu', () => {
  it('the light menu takes the light theme, so 删除 is the light theme red', () => {
    render(<RowMenu label="更多" items={[{ label: '删除第 1 句', danger: true, onSelect: () => undefined }]} onClose={() => undefined} />);
    expect(screen.getByRole('menuitem', { name: '删除第 1 句' }).closest('[data-theme]')?.getAttribute('data-theme')).toBe('light');
    expect(tokens('light')['--ef-danger-text']).toBe('#B3261E');
  });
});

describe('Select', () => {
  it('light theme: the caption has a 1 px edge at 3:1 against the page', () => {
    const file = 'ui/Select.module.css';
    const vars = tokens('light');
    const head = style(file, 'light', ['.head', ".drop:not([data-look='dark']) .head"]);
    const edge = /inset 0 0 0 1px (var\([^)]*\)|#\w+|rgba?\([^)]*\))/.exec(head['box-shadow'] ?? '');
    expect(edge, head['box-shadow']).not.toBeNull();
    expect(contrast(over(paint(edge![1], vars), page('light')), page('light'))).toBeGreaterThanOrEqual(3);
  });
});

describe('Switch', () => {
  const file = 'ui/Switch.module.css';
  // What a light SRow hands down to GameSeg (SRow.module.css).
  const plate = (vars: Record<string, string>): Record<string, string> => ({
    ...vars,
    '--plate-seg-track': 'var(--ef-kit-seg-paper-track)',
    '--plate-seg-knob': 'var(--ef-kit-seg-paper-knob)',
    '--plate-seg-knob-ink': 'var(--ef-kit-seg-paper-knob-ink)',
    '--plate-seg-ink': 'var(--ef-kit-seg-paper-ink)',
  });

  it('on a light settings row it takes the paper look SRow hands to GameSeg, at every size', () => {
    const vars = plate(tokens('light'));
    for (const size of [[], [".sw[data-size='sm']"], [".sw[data-size='xs']"]]) {
      const sw = style(file, 'light', ['.sw', ...size]);
      expect(resolve(sw.background!, { ...vars, ...sw }), size.join()).toBe(vars['--ef-kit-seg-paper-track']);
    }
    const own = { ...vars, ...style(file, 'light', ['.sw']) };
    expect(resolve(style(file, 'light', ['.knob']).background!, own)).toBe(vars['--ef-kit-seg-paper-knob']);
    expect(resolve(style(file, 'light', ['.side']).color!, own)).toBe(vars['--ef-kit-seg-paper-ink']);
    expect(resolve(style(file, 'light', ['.side', ".sw[aria-checked='true'] .side:first-child"]).color!, own)).toBe(vars['--ef-kit-seg-paper-knob-ink']);
  });

  it('disabled on a light settings row, both labels stay legible (3:1)', () => {
    const vars = { ...plate(tokens('light')), ...style(file, 'light', ['.sw']) };
    const row = over(color(vars['--ef-plate-top']!), page('light'));
    const sw = style(file, 'light', ['.sw', '.sw[aria-disabled]']);
    const o = Number(sw.opacity ?? 1);
    const track = over(over(color(resolve(vars['--plate-seg-track']!, vars)), row), row, o);
    const off = over(paint(style(file, 'light', ['.side']).color, vars), track, o);
    expect(contrast(off, track)).toBeGreaterThanOrEqual(3);
    const k = Number(style(file, 'light', ['.knob', '.sw[aria-disabled] .knob']).opacity ?? 1) * o;
    const knob = over(color(resolve(vars['--plate-seg-knob']!, vars)), track, k);
    const on = over(color(resolve(vars['--plate-seg-knob-ink']!, vars)), knob, o);
    expect(contrast(on, knob)).toBeGreaterThanOrEqual(3);
  });
});

describe('Stepper', () => {
  const file = 'ui/game/Stepper.module.css';
  // Nearest theme light (a light settings row in the light theme); a stepper inside any dark scope keeps the dark look.
  const onLight = ".wrap:not(:global([data-theme='dark']) .wrap)";

  it('on a light row the white value reads at 4.5:1 on its well; the dark theme keeps the 30 % black well', () => {
    const vars = { ...tokens('light'), ...style(file, 'light', ['.wrap', onLight]) };
    const row = over(color(vars['--ef-plate-top']!), page('light'));
    const well = over(paint(style(file, 'light', ['.step']).background, vars), row);
    const ink = over(paint(style(file, 'light', ['.wrap']).color, vars), well);
    expect(contrast(ink, well)).toBeGreaterThanOrEqual(4.5);
    const dark = { ...tokens('dark'), ...style(file, 'dark', ['.wrap']) };
    expect(resolve(style(file, 'dark', ['.step']).background!, dark)).toBe('rgb(0 0 0 / 30%)');
  });
});

describe('Failed reply line', () => {
  // The kit draws her bubble dark in the light theme too, so there its buttons take the dark theme's text-button ink.
  const file = 'pages/chat/MessagesPart2.css';
  const hover = ":hover:not([aria-disabled='true'])";
  const keys = (state: string) => [".ended [data-stub='Btn']", `.ended [data-stub='Btn']${state}`];
  const btn = (theme: Theme, state: string) => style('ui/Btn.module.css', theme, ['.text', `.text${state}`]);
  const ink = (theme: Theme, state: string, kit: boolean) => {
    const got = { ...btn(theme, state), ...style(file, theme, keys(state)) };
    if (kit)
      for (const sel of keys(state))
        for (const r of rules(read(file))) if (r.selectors.includes(norm(`:global(html[data-kit][data-theme='${theme}']) ${sel}`))) Object.assign(got, r.decls);
    return paint(got['--btn-fg'], tokens(theme));
  };
  const darkInk = (state: string) => paint(btn('dark', state)['--btn-fg'], tokens('dark'));

  it('its 前往 / 重试 / 详情 keys read in the dark ink on the kit’s dark bubble in both themes, and still change on hover', () => {
    for (const state of ['', hover]) {
      for (const kit of [false, true]) expect(ink('dark', state, kit), `dark${state} kit=${kit}`).toEqual(darkInk(state));
      expect(ink('light', state, true), `light${state}`).toEqual(darkInk(state));
      expect(ink('light', state, false), `light${state} without kit`).toEqual(paint(btn('light', state)['--btn-fg'], tokens('light')));
    }
    expect(darkInk(hover)).not.toEqual(darkInk(''));
  });
});

describe('Btn busy with reduced motion', () => {
  const file = 'ui/Btn.module.css';
  const busy = ".btn[aria-busy='true'] .face";
  const still = `:global([data-reduce-motion]) ${busy}`;
  /** The stripe colour of a repeating gradient's last stop, its positions cut off. */
  const stripe = (gradient: string) => color(split(/\((.*)\)$/.exec(gradient)![1]!).at(-1)!.replace(/(\s+[\d.]+px)+$/, ''));

  it('its still hatch stands apart from the capsule in every variant and theme, also on a disabled key', () => {
    for (const theme of ['dark', 'light'] as const) {
      for (const v of ['ghost', 'primary', 'secondary', 'danger']) {
        for (const state of [[], [".btn[aria-disabled='true']"]]) {
          const got = style(file, theme, ['.btn', `.${v}`, ...state, busy, still]);
          const vars = { ...tokens(theme), ...got };
          const fill = paint(got['--btn-fill'], vars);
          expect(contrast(over(stripe(resolve(got['background-image']!, vars)), fill), fill), `${theme} ${v} ${state.join()}`).toBeGreaterThanOrEqual(1.5);
        }
      }
    }
  });

  it('the system setting draws the same still hatch as the app setting', () => {
    const media = [...read(file).matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]!).find((b) => b.includes('aria-busy'))!;
    expect(media).toContain(`background-image: ${style(file, 'dark', [busy, still])['background-image']};`);
  });
});
