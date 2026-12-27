import { openTable, readTable } from './api';

/** Open the choice of games only when the previous one has ended or the table is empty. */
export async function dealCards() {
  const g = (await readTable()).game;
  if (g === null || g.phase === 'game_over') await openTable();
}
