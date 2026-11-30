import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextMenu, InfoTip, Menu, Select, Sheet } from '../../src/ui';

// jsdom applies no CSS modules, so a plain rule stands in for each overlay's [data-closing] exit animation.
function exitRule() {
  const style = document.createElement('style');
  style.textContent = '[data-closing] { animation-name: out; animation-duration: 1s; }';
  document.head.appendChild(style);
  return style;
}

afterEach(() => {
  cleanup();
  document.head.querySelectorAll('style').forEach((s) => s.remove());
  document.body.innerHTML = '';
});

const flush = () => act(async () => {});

const cases: Array<{ name: string; role: string; open: () => ReactElement; close: (rerender: (ui: ReactElement) => void) => void }> = [
  {
    name: 'Sheet',
    role: 'dialog',
    open: () => <Sheet open title="详情" />,
    close: (rerender) => rerender(<Sheet open={false} title="详情" />),
  },
  {
    name: 'Menu',
    role: 'menu',
    open: () => <Menu label="管理" items={[{ kind: 'item', label: '重命名' }]} />,
    close: () => fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' }),
  },
  {
    name: 'ContextMenu',
    role: 'menu',
    open: () => <ContextMenu label="操作" items={[{ kind: 'item', label: '复制' }]} at={{ x: 10, y: 10 }} onClose={() => {}} />,
    close: (rerender) => rerender(<ContextMenu label="操作" items={[{ kind: 'item', label: '复制' }]} at={null} onClose={() => {}} />),
  },
  {
    name: 'Select',
    role: 'listbox',
    open: () => <Select label="主动程度" value="m" options={[{ value: 'm', label: '适中' }]} />,
    close: () => fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' }),
  },
  {
    name: 'InfoTip',
    role: 'tooltip',
    open: () => <InfoTip>说明句。</InfoTip>,
    close: () => fireEvent.blur(screen.getByRole('button', { name: '说明' })),
  },
];

function opened(c: (typeof cases)[number]) {
  const r = render(c.open());
  if (c.name === 'Menu' || c.name === 'Select') fireEvent.click(screen.getAllByRole('button')[0]!);
  if (c.name === 'InfoTip') fireEvent.focus(screen.getByRole('button', { name: '说明' }));
  expect(screen.getByRole(c.role)).toBeTruthy();
  return r;
}

describe('overlay exit', () => {
  for (const c of cases) {
    it(`${c.name} leaves an inert copy until its exit animation ends`, async () => {
      exitRule();
      const { rerender } = opened(c);
      c.close(rerender);
      await flush();
      expect(screen.queryByRole(c.role)).toBeNull();
      const ghost = document.querySelector<HTMLElement>('[data-closing]');
      expect(ghost?.getAttribute('role') ?? ghost?.querySelector(`[role="${c.role}"]`)?.getAttribute('role')).toBe(c.role);
      expect(ghost?.getAttribute('aria-hidden')).toBe('true');
      expect(ghost?.inert).toBe(true);
      fireEvent.animationEnd(ghost!);
      expect(document.querySelector('[data-closing]')).toBeNull();
    });

    it(`${c.name} drops at once when no exit animation applies (reduced motion)`, async () => {
      const { rerender } = opened(c);
      c.close(rerender);
      await flush();
      expect(document.querySelector('[data-closing]')).toBeNull();
    });
  }
});
