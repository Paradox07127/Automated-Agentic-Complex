import type { ReactNode } from 'react';
import type { CanvasRect, CanvasTone } from './geometry';
import { at, toneStyle } from './tone';
import styles from './CanvasGroup.module.css';

/**
 * Group frame behind its member nodes. tree: a rounded area, a title with a colour strip and a count at the top right. editor: a dashed chain frame, the title and the count side by side on its top edge.
 */
export interface CanvasGroupProps {
  id: string;
  /** Node ids inside; the frame is sized round them (groupFrame). */
  members: string[];
  title: ReactNode;
  count?: ReactNode;
  /** Colour of the strip before the title; yellow when not given. */
  tone?: CanvasTone;
}

/** Writes a frame rect onto the element (also used per drag frame). */
export function placeFrame(el: HTMLElement, r: CanvasRect) {
  el.style.transform = at(r);
  el.style.width = `${r.w}px`;
  el.style.height = `${r.h}px`;
}

export function CanvasGroup({ id, title, count, tone, frame }: CanvasGroupProps & { frame: CanvasRect }) {
  return (
    <div className={styles.group} data-group={id} style={{ transform: at(frame), width: frame.w, height: frame.h, ...toneStyle(tone) }}>
      <span className={styles.head}>
        <b className={styles.title}>
          {title}
        </b>
        {count != null && (
          <em className={styles.count}>
            {count}
          </em>
        )}
      </span>
    </div>
  );
}
