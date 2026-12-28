import { lazy, Suspense } from 'react';
import type { DanceLyrics as Words } from '../../../../protocol/ui-bridge/motion.mts';
import { Lyrics, type LyricsClock } from './Lyrics';

const EffectLyrics = lazy(() => import('./EffectLyrics'));

/** The lyrics of a dance in time with it: lines in the box of `className`, those of an ASS file over all of the box around that. */
export function DanceLyrics({ words, className, ...clock }: LyricsClock & { words: Words; className: string | undefined }) {
  if ('script' in words) return <Suspense><EffectLyrics {...words} {...clock} /></Suspense>;
  return <div className={className} data-theme="dark"><Lyrics lines={words.lines} {...clock} /></div>;
}
