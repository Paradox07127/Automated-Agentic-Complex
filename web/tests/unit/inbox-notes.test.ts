import { expect, it } from 'vitest';
import { readNote } from '../../src/pages/inbox/notes';

const MARKED = `<!-- mail: 新界面 | New interface -->
**App 1.2** · Beta / 开发版

<!-- lang:zh -->
## 这次可以试什么

- **New York 风格的界面**。
  - 深色也重画了。
- ![shot](https://example.com/x.png)

## 已知问题

- 还没有走查。

<!-- lang:en -->
## Download

| Mac | App.dmg |

### Windows

- Portable build.

## What's new

- **设定 (Settings)** is redrawn.
- 恢复默认 works.
`;
const JAPANESE = '\n<!-- lang:ja -->\n## ダウンロード\n\n- 携帯版。\n\n## 新機能\n\n- 設定を描き直しました。\n';

it('shows the part of the display language, English where there is none, and counts its changes', () => {
  const zh = readNote(MARKED, 'App 1.2', 'zh-Hans');
  expect([zh.title, zh.count]).toEqual(['新界面', 1]);
  expect(zh.text).toContain('New York 风格的界面');
  expect(zh.text).not.toMatch(/redrawn|Beta|example\.com|<!--/);
  const en = readNote(MARKED, 'App 1.2', 'en');
  expect(en).toEqual({ title: 'New interface', text: "## What's new\n\n- **设定 (Settings)** is redrawn.\n- 恢复默认 works.", count: 2 });
  expect(readNote(MARKED, 'App 1.2', 'ja')).toEqual(en);
  expect(readNote(MARKED + JAPANESE, 'App 1.2', 'ja')).toMatchObject({ text: '## 新機能\n\n- 設定を描き直しました。', count: 1 });
});

it('reads Japanese that GitHub does not show, and keeps it and what follows out of the other mails', () => {
  const body = `${MARKED}<!-- lang:ja\n## 新機能\n\n- 設定を描き直しました。\n-->\n<!-- lang:en -->\n\n[Commits](https://example.com)\n`;
  expect(readNote(body, 'App 1.2', 'ja')).toMatchObject({ text: '## 新機能\n\n- 設定を描き直しました。', count: 1 });
  expect(readNote(body, 'App 1.2', 'en')).toEqual(readNote(MARKED, 'App 1.2', 'en'));
});

it('keeps what follows a comment of several lines in a part whose mark is closed', () => {
  const body = '<!-- lang:en -->\n- One.\n<!-- to do:\ncheck\n-->\n- Two.\n';
  expect(readNote(body, 'App 1.2', 'en')).toMatchObject({ text: '- One.\n\n- Two.', count: 2 });
});

it('shows a body without marks whole, under the release’s own name', () => {
  const body = '## 修复\n\n- 一。\n\n## Fixes\n\n- One.';
  expect(readNote(body, 'App 1.1', 'en')).toEqual({ title: 'App 1.1', text: body, count: 2 });
});
