import type { ReactNode } from 'react';
import type { NavTarget } from '../../../shell/nav';
import { HeadBubble } from '../bubble/HeadBubble';
import { Speech } from '../bubble/Speech';
import type { CollapseTimer } from '../bubble/useCollapse';
import type { Bar } from './commReducer';
import bubble from '../bubble/Bubble.module.css';

export interface SubtitleProps {
  bar: Bar;
  /** A side session's answer, under her line. */
  side: Bar | null;
  name: string;
  /** 展开全文: the line whole in the 通讯窗. */
  onOpen: (bar: Bar) => void;
  go: (to: NavTarget) => void;
  /** 回复 · 停止 · the votes, on hover under the card. */
  acts: ReactNode;
  /** ✕, on the card's top right corner, on hover. */
  close: ReactNode;
  timer: CollapseTimer | null;
  speaking: boolean;
  hovered: boolean;
}

/**
 * 字幕条: while she is hidden or full screen covers her, her line in the bubble's card under the menu bar, without a tail and
 * with her name over it; the hover row, ✕ and time line are the bubble's. The card stays where native puts it.
 */
export function Subtitle({ bar, side, name, onOpen, go, acts, close, timer, speaking, hovered }: SubtitleProps) {
  return (
    <HeadBubble kind="speech" textKey={`line:${bar.id}`} acts={acts} close={close} timer={timer} speaking={speaking} hovered={hovered} drag={false}>
      <div className={bubble.main}>
        {[bar, side].map(
          (b, i) =>
            b && (
              <div key={b.id} data-subtitle="">
                <Speech bar={b} name={i === 0 ? name : ''} onOpen={() => onOpen(b)} go={go} />
              </div>
            ),
        )}
      </div>
    </HeadBubble>
  );
}
