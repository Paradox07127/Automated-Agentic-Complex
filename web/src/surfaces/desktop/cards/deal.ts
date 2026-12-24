import { readTable, startGame } from './api';

/** Opens the table: agentd's start deals a new game over one already on it; an ended one stays there until then. */
export async function dealCards() {
  const g = (await readTable()).game;
  if (g === null || g.phase === 'game_over') await startGame();
}
