import { describe, expect, it, vi } from 'vitest';
import { inline, readNote } from '../../src/pages/inbox/notes';
import { dayText } from '../../src/pages/inbox/when';

describe('dayText', () => {
  it('writes dates with one formatter per language, not a new one per call', () => {
    const perCall = vi.spyOn(Date.prototype, 'toLocaleDateString');
    const made = vi.spyOn(Intl, 'DateTimeFormat');
    try {
      const days = [new Date(2026, 11, 20, 12), new Date(2026, 9, 28, 12), new Date(2025, 0, 2, 12)].map((d) => dayText(d.getTime()));
      expect(days[0]).toMatch(/2026.12.20/);
      expect(perCall).not.toHaveBeenCalled();
      expect(made.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

const BOTH = `**App 1.2** · Beta / 开发版

## 这次可以试什么

- **新界面**。所有页面重画，参考 New York 风格。
- **打牌（二十一点）**。加入商店。

## 修复

- 列表里不再出现旧的 Launcher。（[#1](https://github.com/a/b/issues/1)）

## 已知问题

- 还没有走查。

## What's new

- **New interface:** every page is redrawn.

## Fixes

- 设定 and 恢复默认 work.
`;

const ENGLISH = `<!-- internal: do not show -->
> Beta build.

## Before you update

- The app offers this version by itself (menu: 检查更新 / Check for updates).

## Download / 下载

| Your computer | Download this |
|---|---|
| **Mac** | [\`App.dmg\`](https://github.com/a/b/App.dmg) |

- **Portable** build for Windows.

## What's new

- **Voice:** a cancel key
  beside the download.
- ![shot](https://example.com/x.png)

## Known issues

- None that we know.
`;

describe('readNote', () => {
  it('shows one language of a body that holds both, and counts all but the known issues', () => {
    const zh = readNote(BOTH, 'App 1.2', 'zh-Hans');
    expect(zh.sections.map((s) => [s.kind, s.items.length])).toEqual([['new', 2], ['fixes', 1], ['known', 1]]);
    expect([zh.title, zh.count]).toEqual(['新界面、打牌（二十一点）', 3]);
    const en = readNote(BOTH, 'App 1.2', 'en');
    expect(en.sections.map((s) => [s.kind, s.items[0]])).toEqual([['new', '**New interface:** every page is redrawn.'], ['fixes', '设定 and 恢复默认 work.']]);
    expect(en.title).toBe('New interface');
    expect(readNote(BOTH, 'App 1.2', 'ja')).toEqual(en);
  });

  it('judges a section on the words shown, not on its links\' addresses', () => {
    const body = "## 新功能\n\n- 新界面。\n\n## 修复\n\n- 修复崩溃（[#12](https://github.com/some-owner/agentic-complex/issues/12)）\n\n## What's new\n\n- New interface.\n\n## Fixes\n\n- A crash.\n";
    const kinds = (lang: 'zh-Hans' | 'en') => readNote(body, 'App 1.5', lang).sections.map((s) => s.title);
    expect([kinds('zh-Hans'), kinds('en')]).toEqual([['新功能', '修复'], ["What's new", 'Fixes']]);
  });

  it('shows an English note to everyone, without its download section, tables, images and comments', () => {
    const note = readNote(ENGLISH, 'App 1.1', 'zh-Hans');
    expect(note.sections).toEqual([
      { kind: null, title: 'Before you update', items: ['The app offers this version by itself (menu: 检查更新 / Check for updates).'] },
      { kind: 'new', title: "What's new", items: ['**Voice:** a cancel key beside the download.'] },
      { kind: 'known', title: 'Known issues', items: ['None that we know.'] },
    ]);
    expect([note.title, note.count]).toEqual(['Voice', 1]);
  });

  it('reads fixes and removals written as one paragraph after the list, and no other paragraph', () => {
    const body = "## What's new\n\n- **Voice:** a cancel key.\n\nFixes: the list is right; recording recovers.\n\nRemoved: the old page.\n\nFull list of commits: [a](https://a.dev)\n";
    const note = readNote(body, 'App 1.3', 'en');
    expect(note.sections.map((s) => [s.kind, s.title, s.items])).toEqual([
      ['new', "What's new", ['**Voice:** a cancel key.']],
      ['fixes', 'Fixes', ['the list is right', 'recording recovers.']],
      [null, 'Removed', ['the old page.']],
    ]);
    expect(note.count).toBe(4);
  });

  it('reads a one-paragraph section on over a line break', () => {
    const body = "## What's new\n\n- **Voice:** a cancel key.\n\nFixes: the list is right;\nrecording recovers.\n\nChanges: the list\nis sorted; a key moved.\n";
    const note = readNote(body, 'App 1.3', 'en');
    expect(note.sections.map((s) => [s.title, s.items])).toEqual([
      ["What's new", ['**Voice:** a cancel key.']],
      ['Fixes', ['the list is right', 'recording recovers.']],
      ['Changes', ['the list is sorted', 'a key moved.']],
    ]);
    expect(note.count).toBe(5);
  });

  it('keeps a numbered sub-list under its entry', () => {
    const note = readNote("## What's new\n\n- Voice:\n  1. on Mac\n  2. on Windows\n- Dance.\n", 'App 1.4', 'en');
    expect(note.sections[0]!.items).toEqual(['Voice:\n1. on Mac\n2. on Windows', 'Dance.']);
  });

  it('takes a Chinese section after the English ones as Chinese', () => {
    const body = "## What's new\n\n- A cancel key.\n\n## 修复\n\n- 录音能恢复。\n";
    const titles = (lang: 'zh-Hans' | 'en') => readNote(body, 'v1', lang);
    expect([titles('zh-Hans').sections.map((s) => s.title), titles('zh-Hans').count]).toEqual([['修复'], 1]);
    expect([titles('en').sections.map((s) => s.title), titles('en').count]).toEqual([["What's new"], 1]);
  });

  it('keeps sub-entries under their entry and a table whole; a table is not a change', () => {
    const body = "## What's new\n\n- **Voice:** new\n  engine.\n  - on Mac\n  - on Windows\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- Dance.\n";
    const note = readNote(body, 'App 1.4', 'en');
    expect(note.sections[0]!.items).toEqual(['**Voice:** new engine.\n- on Mac\n- on Windows', '| a | b |\n|---|---|\n| 1 | 2 |', 'Dance.']);
    expect(note.count).toBe(2);
  });

  it('starts a new table under each heading', () => {
    const body = '## Changes\n| a | b |\n|---|---|\n| 1 | 2 |\n## Fixes\n| c | d |\n|---|---|\n| 3 | 4 |';
    const note = readNote(body, 'v1', 'en');
    expect(note.sections.map((s) => [s.kind, s.items])).toEqual([
      ['changes', ['| a | b |\n|---|---|\n| 1 | 2 |']],
      ['fixes', ['| c | d |\n|---|---|\n| 3 | 4 |']],
    ]);
    expect(note.count).toBe(0);
  });

  it('reads no empty entry after a paragraph\'s last semicolon', () => {
    const note = readNote('Fixes: recording recovers; playback stops;', 'v1', 'en');
    expect(note.sections.map((s) => [s.kind, s.items])).toEqual([['fixes', ['recording recovers', 'playback stops']]]);
    expect(note.count).toBe(2);
  });

  it('takes a section under a Chinese heading as Chinese however many English names it holds', () => {
    const body = "## 新功能\n- 支持 Windows ARM builds and Intel Mac devices.\n## What's new\n- Supports Windows ARM builds and Intel Mac devices.";
    const zh = readNote(body, 'v1', 'zh-Hans');
    expect([zh.sections.map((s) => s.title), zh.count]).toEqual([['新功能'], 1]);
    const en = readNote(body, 'v1', 'en');
    expect([en.sections.map((s) => s.title), en.count]).toEqual([["What's new"], 1]);
  });

  it('takes the title from the mail comment by language, English where it has none, else the release name', () => {
    const body = `${BOTH}\n<!-- mail: 界面重画 | Redrawn -->`;
    expect(['zh-Hans', 'en', 'ja'].map((l) => readNote(body, 'App 1.2', l as 'en').title)).toEqual(['界面重画', 'Redrawn', 'Redrawn']);
    expect(readNote('First release.\r\n', 'App 1.0', 'en')).toEqual({ title: 'App 1.0', count: 0, sections: [{ kind: null, title: '', items: ['First release.'] }] });
  });
});

describe('inline', () => {
  it('makes an issue reference a small link, brackets and all, and links only https addresses', () => {
    const issue = { kind: 'link', url: 'https://github.com/a/b/issues/1', issue: true, children: [{ kind: 'text', text: '#1' }] };
    expect(inline('已修复。（[#1](https://github.com/a/b/issues/1)）')).toEqual([{ kind: 'text', text: '已修复。' }, issue]);
    expect(inline('（Windows，[#1](https://github.com/a/b/issues/1)）')).toEqual([{ kind: 'text', text: '（Windows，' }, issue, { kind: 'text', text: '）' }]);
    expect(inline('[run](javascript:alert) **[site](https://a.dev)**')).toEqual([
      { kind: 'text', text: 'run' },
      { kind: 'text', text: ' ' },
      { kind: 'bold', children: [{ kind: 'link', url: 'https://a.dev', issue: false, children: [{ kind: 'text', text: 'site' }] }] },
    ]);
  });
});
