import { describe, expect, it } from 'vitest';
import { inline, readNote } from '../../src/pages/inbox/notes';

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

  it('shows an English note to everyone, without its download section, tables, images and comments', () => {
    const note = readNote(ENGLISH, 'App 1.1', 'zh-Hans');
    expect(note.sections).toEqual([
      { kind: null, title: 'Before you update', items: ['The app offers this version by itself (menu: 检查更新 / Check for updates).'] },
      { kind: 'new', title: "What's new", items: ['**Voice:** a cancel key beside the download.'] },
      { kind: 'known', title: 'Known issues', items: ['None that we know.'] },
    ]);
    expect([note.title, note.count]).toEqual(['Voice', 1]);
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
