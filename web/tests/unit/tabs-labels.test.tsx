import { useState } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SetNav } from '../../src/pages/settings/SetNav';
import { SETTING_GROUPS, type GroupId } from '../../src/domain/pageTabs';
import { Tabs } from '../../src/ui';
import { TabsDemos } from '../../src/ui/Tabs.demos';
import { pluginsOn, pluginsReset } from './plugins';

// Every plug-in on, so every group has its tab.
beforeEach(() => pluginsOn());
afterEach(() => {
  cleanup();
  pluginsReset();
});

// 功能 ('perm') is a page of its own, not a tab.
const LABELS = SETTING_GROUPS.filter((g) => g.id !== 'perm').map((g) => g.label);

function Nav({ marks = {} }: { marks?: Partial<Record<GroupId, string>> }) {
  const [group, setGroup] = useState<GroupId>('privacy');
  return <SetNav group={group} searching={false} marks={marks} drafts={[]} onGroup={setGroup} />;
}

describe('icon tabs show their names', () => {
  it('writes each name as visible text in its cell, not only in a tooltip', () => {
    render(<Nav />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.getAttribute('data-tab'))).toHaveLength(LABELS.length);
    tabs.forEach((tab, i) => {
      const name = within(tab).getByText(LABELS[i]!);
      expect(name.closest('[aria-hidden="true"]')).toBeNull();
      expect(tab.getAttribute('aria-label')).toBeNull();
    });
  });

  it('moves aria-selected with the pick, by click and by Q / E', () => {
    render(<Nav />);
    const selected = () => screen.getAllByRole('tab').filter((t) => t.getAttribute('aria-selected') === 'true').map((t) => t.getAttribute('data-tab'));
    expect(selected()).toEqual(['privacy']);
    fireEvent.click(screen.getByRole('tab', { name: /快捷键/ }));
    expect(selected()).toEqual(['keys']);
    cleanup();

    render(<Tabs label="页签" value="a" tabs={[{ id: 'a', label: '甲', icon: 'play' }, { id: 'b', label: '乙', icon: 'look' }]} />);
    const on = () => screen.getAllByRole('tab').map((t) => t.getAttribute('aria-selected'));
    expect(on()).toEqual(['true', 'false']);
    fireEvent.keyDown(window, { key: 'e' });
    expect(on()).toEqual(['false', 'true']);
    fireEvent.keyDown(window, { key: 'q' });
    expect(on()).toEqual(['true', 'false']);
  });

  it('explains the ◆ mark when the cell is hovered, and keeps the bare name as the tab title', () => {
    render(<Nav marks={{ privacy: '辅助功能、屏幕录制未允许' }} />);
    const privacy = screen.getByRole('tab', { name: /隐私与数据/ });
    expect(privacy.getAttribute('title')).toBe('隐私与数据');
    expect(within(privacy).getByText('隐私与数据').closest('[title]')?.getAttribute('title')).toBe('隐私与数据：辅助功能、屏幕录制未允许');
    expect(privacy.querySelector('svg')?.closest('[title]')?.getAttribute('title')).toBe('隐私与数据：辅助功能、屏幕录制未允许');
    const about = screen.getByRole('tab', { name: /^关于/ });
    expect(within(about).getByText('关于').closest('[title]')).toBe(about);
  });
});

describe('icon tabs in groups', () => {
  it('opens a new group with a gap cell: a longer, stronger divider before it, and Q / E still walk every cell', () => {
    const demo = TabsDemos.find((d) => d.name === 'groups')!;
    render(<Tabs {...demo.props} />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.hasAttribute('data-gap'))).toEqual(demo.props.tabs.map((t) => !!t.gap));
    expect(tabs.filter((t) => t.hasAttribute('data-gap'))).toHaveLength(1);
    const on = () => screen.getAllByRole('tab').findIndex((t) => t.getAttribute('aria-selected') === 'true');
    const start = on();
    fireEvent.keyDown(window, { key: 'e' });
    expect(on()).toBe(start + 1);
  });
});
