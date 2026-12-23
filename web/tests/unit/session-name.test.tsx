import { expect, it } from 'vitest';
import { sessionName } from '../../src/domain';

it.each([
  ['C:\\w\\repo\\.claude\\worktrees\\ab12', 'repo · 子任务'],
  ['C:\\w\\repo\\', 'repo'],
  ['\\\\server\\share\\repo', 'repo'],
])('a session in the Windows folder %s is named %s', (cwd, name) => expect(sessionName(cwd)).toBe(name));
