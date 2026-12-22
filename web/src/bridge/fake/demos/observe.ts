import { OBS_PAUSE, OBS_SEGMENTS } from '../../../mock/observe';
import { demo } from '../../../pages/observe/demoSlot';

Object.assign(demo, {
  b11: { segments: OBS_SEGMENTS, pause: OBS_PAUSE },
});
