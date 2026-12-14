import { describe, expect, it } from 'vitest';
import { gameClips } from '../../src/design/gameClips.generated';
import { delayClip, pickTracks } from '../../src/ui';

describe('game clip helpers', () => {
  it('keeps only the picked tracks', () => {
    const c = pickTracks(gameClips.missionIn, ['list', 'listBody']);
    expect(c.duration).toBe(gameClips.missionIn.duration);
    expect(c.tracks.map((t) => `${t.key}.${t.property}`)).toEqual(['list.opacity', 'listBody.translate']);
  });

  it('holds the first frame for the delay, then runs the clip at its own pace', () => {
    const src = gameClips.missionCellIn;
    expect(delayClip(src, 0)).toBe(src);
    const c = delayClip(src, 100);
    expect(c.duration).toBeCloseTo(src.duration + 100);
    const frames = c.tracks[0]!.keyframes;
    expect(frames[0]).toMatchObject({ offset: 0, value: 0, easing: 'linear' });
    expect(frames[1]!.offset).toBeCloseTo(100 / 300);
    expect(frames[1]!.value).toBe(0);
    expect(frames.at(-1)).toMatchObject({ offset: 1, value: 1 });
  });
});
