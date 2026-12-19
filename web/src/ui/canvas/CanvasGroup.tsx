import type { ReactNode } from 'react';
import type { CanvasRect, CanvasTone } from './geometry';
import { at, toneStyle } from './tone';
import styles from './CanvasGroup.module.css';

/**
 * Group frame behind its member nodes. tree: a rounded area, a title with a colour strip and a count at the top right; dashed
 * for a group still to fill. editor: a dashed chain frame, the title and the count side by side on its top edge.
 */
export interface CanvasGroupProps {
  id: string;
  /** Node ids inside; the frame is sized round them (groupFrame). */
  members: string[];
  title: ReactNode;
  /** e.g. 2/4. */
  count?: ReactNode;
  /** Colour of the strip before the title; yellow when not given. */
  tone?: CanvasTone;
  /** Dashed outline, no fill (the user's own plug-ins). */
  dashed?: boolean;
}

/** Writes a frame rect onto the element (also used per drag frame). */
export function placeFrame(el: HTMLElement, r: CanvasRect) {
  el.style.transform = at(r);
  el.style.width = `${r.w}px`;
  el.style.height = `${r.h}px`;
}

export function CanvasGroup({ id, title, count, tone, dashed, frame }: CanvasGroupProps & { frame: CanvasRect }) {
  return (
    <div className={styles.group} data-group={id} data-dashed={dashed || undefined} style={{ transform: at(frame), width: frame.w, height: frame.h, ...toneStyle(tone) }}>
      <span className={styles.head}>
        <b className={styles.title} data-title="">
          {title}
        </b>
        {count != null && (
          <em className={styles.count} data-count="">
            {count}
          </em>
        )}
      </span>
    </div>
  );
}
