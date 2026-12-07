import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CountdownRing } from '../../src/charts';
import { DataTable } from '../../src/charts/ChartTable';
import { NodeChain } from '../../src/charts/NodeChain';
import { NodeChainDemos } from '../../src/charts/NodeChain.demos';
import { chartCatalog } from '../fixtures/catalog/catalog';

afterEach(cleanup);

const demo = <T,>(list: Array<{ name: string; props: T }>, name: string): T => {
  const d = list.find((x) => x.name === name);
  if (!d) throw new Error(`no demo ${name}`);
  return d.props;
};

const ref = (el: Element, attr: string) => {
  const ids = el.getAttribute(attr);
  return ids ? ids.split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ').trim() : '';
};

/** Accessible title of a drawing: the element its aria-labelledby names, else its aria-label. */
const titleOf = (el: Element) => ref(el, 'aria-labelledby') || (el.getAttribute('aria-label') ?? '');

// ChartState wraps a chart; CountdownRing is a role=timer readout and CountdownLine its aria-hidden decoration (checked below).
const NOT_DRAWINGS = new Set(['ChartState', 'CountdownRing', 'CountdownLine']);
/** Charts that carry a separate description besides the title. */
const DESCRIBED = new Set(['NodeChain']);

describe('every chart is a role=img with a title', () => {
  for (const e of chartCatalog.filter((c) => !NOT_DRAWINGS.has(c.name))) {
    for (const d of e.demos) {
      it(`${e.name}/${d.name}`, () => {
        const { container } = render(<e.component {...d.props} />);
        const root = container.querySelector(`[data-stub="${e.name}"]`);
        if (root?.hasAttribute('data-empty') || root?.hasAttribute('data-table')) return;
        if (e.name === 'NodeChain' && (d.props.nodes as Array<{ tip?: string }>).some((n) => n.tip)) {
          // Nodes with a tip take focus, so the chain stays a labelled list.
          const ol = container.querySelector('ol') as Element;
          expect(ol.getAttribute('role')).toBeNull();
          expect(titleOf(ol)).toBe(d.props.label);
          expect(ref(ol, 'aria-describedby')).not.toBe('');
          return;
        }
        const imgs = [...container.querySelectorAll('[role="img"]')];
        expect(imgs.length, 'role=img').toBeGreaterThan(0);
        for (const img of imgs) expect(titleOf(img), 'title').not.toBe('');
        // role=img children are presentational, so nothing focusable may sit inside one.
        expect(container.querySelector('[role="img"] button, [role="img"] [tabindex]'), 'focusable inside role=img').toBeNull();
        if (DESCRIBED.has(e.name)) {
          const main = imgs.find((i) => i.hasAttribute('aria-labelledby'));
          expect(main, 'title element').toBeTruthy();
          expect(document.getElementById(main?.getAttribute('aria-labelledby') ?? '')?.hasAttribute('data-chart-title')).toBe(true);
          expect(ref(main as Element, 'aria-describedby'), 'desc').not.toBe('');
        }
      });
    }
  }

  it('keeps the countdown a named timer', () => {
    const { container } = render(<CountdownRing secondsLeft={23} windowS={55} />);
    const el = container.querySelector('[role="timer"]') as Element;
    expect(titleOf(el)).toContain('窗口 55 秒');
    expect(titleOf(el)).toMatch(/^剩余 23 秒/);
  });
});

describe('pick targets are keyboard buttons', () => {
  const press = (el: Element, key: string) => fireEvent.keyDown(el, { key });

  it('DataTable rows with onRow', () => {
    const onRow = vi.fn();
    const { container } = render(<DataTable caption="表" columns={[{ label: '名' }]} rows={[{ key: 'a', cells: ['A'] }, { key: 'b', cells: ['B'] }]} onRow={onRow} />);
    const rows = [...container.querySelectorAll('tbody tr')];
    for (const r of rows) expect(r.getAttribute('tabindex')).toBe('0');
    press(rows[1]!, 'Enter');
    expect(onRow).toHaveBeenCalledWith('b');
    cleanup();
    const still = render(<DataTable caption="表" columns={[{ label: '名' }]} rows={[{ key: 'a', cells: ['A'] }]} />);
    expect(still.container.querySelector('tbody tr[tabindex]')).toBeNull();
  });
});

describe('chart text reaches assistive tech whole', () => {
  it('NodeChain at main size names its segment durations in the description', () => {
    const { container } = render(<NodeChain {...demo(NodeChainDemos, 'delivery')} />);
    const ol = container.querySelector('ol') as Element;
    const desc = ref(ol, 'aria-describedby');
    for (const l of ['1 m', '3 m', '等待 2 m']) expect(desc).toContain(l);
  });
});
