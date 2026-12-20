import type { WireTurn } from '../../src/domain/wire';
import { atS } from '../../src/mock/fixtures/clock';
import { C1 } from '../../src/mock/fixtures/ids';
import { wireTurn } from '../../src/mock/fixtures/wire/chat';

/** `GET /conversations/{C1}/turns` (oldest first). */
export const WIRE_TURNS: WireTurn[] = [
  wireTurn(C1, 301, 'tr8', 'text', '帮我整理这周的提交，出一份周报，放到 ~/Documents/周报。', '好，我先看这周 demo-app 仓库的提交记录，再按目录归到项目里。', atS(14, 14), atS(14, 14, 12)),
  wireTurn(C1, 305, 'tr7', 'text', '按项目分组，不要按日期。', '改好了：Companion 58 条、agentd 41 条、渲染管线 29 条、其他 14 条。v2 已交付，待复核。', atS(14, 25, 51), atS(14, 26)),
];
