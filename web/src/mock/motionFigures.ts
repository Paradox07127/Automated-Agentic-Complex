// GET /characters/:character_id/motion-figures (C6): one standing figure and one that waves.
import type { MockRoute } from './types';

const TRUNK = ['trunk', 90, 690, -90, 690, -40, 330, 40, 330];
const LEGS = [['leg', 40, 330, 50, 180, 55, 20], ['leg', -40, 330, -50, 180, -55, 20]];
const HEAD = ['head', 0, 860];
const LEFT = ['arm', 90, 690, 140, 540, 150, 400];

const FIGURES = {
  idle: [...LEGS, TRUNK, HEAD, LEFT, ['arm', -90, 690, -140, 540, -150, 400]],
  wave: [...LEGS, TRUNK, HEAD, LEFT, ['arm', -90, 690, -230, 740, -220, 920]],
};

export const routes: MockRoute[] = [
  { method: 'GET', path: '/characters/:character_id/motion-figures', handler: () => ({ status: 200, body: { figures: FIGURES } }) },
];
