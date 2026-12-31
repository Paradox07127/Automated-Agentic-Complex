import { Component, createRef, type ReactNode } from 'react';
import { gameClips } from '../design/gameClips.generated';
import { fxCalm, playOnce } from '../ui/fx';
import { runsEnd, startClip } from '../ui/fx/ToggleClip';
import styles from './pageExit.module.css';
import { findRoute } from './registry';

/** Pages without a clip, or whose clip finds none of its nodes, fade with missionOut's timing. */
const FADE = gameClips.missionOut;

export interface PageExitProps {
  /** Route id of the location; a change of search params alone keeps it. */
  id: string;
  /** The page's own ground starts at the window's top edge, under the top. */
  underTop: boolean;
  children: ReactNode;
}

interface Leaving {
  id: string;
  page: HTMLElement;
  scrollTop: number;
}

/** The box of the page on screen. When the route id changes, the page that leaves stays, inert, while its out clip plays over the next one. */
export class PageExit extends Component<PageExitProps> {
  private readonly page = createRef<HTMLDivElement>();

  /** Before React commits the change: the leaving page still has the place, the size and the search params it was shown with. */
  override getSnapshotBeforeUpdate(prev: Readonly<PageExitProps>): Leaving | null {
    if (prev.id === this.props.id || fxCalm()) return null;
    const page = this.page.current!;
    const box = page.parentElement!;
    // The scroll box is not positioned, so the page is placed in its offsetParent and does not scroll with the next one; it stays
    // inside the box in the tree so its @container page queries still match.
    Object.assign(page.style, { top: `${box.offsetTop}px`, left: `${box.offsetLeft}px`, width: `${box.clientWidth}px`, height: `${box.clientHeight}px` });
    // The next page may have no top, or other bars under it.
    const shown = getComputedStyle(page);
    for (const v of ['--shell-top-h', '--bars-h']) page.style.setProperty(v, shown.getPropertyValue(v));
    // React takes the page out in this commit. It stays in this once: a copy of it, or the page put back, would be drawn anew.
    box.removeChild = (node) => {
      Reflect.deleteProperty(box, 'removeChild');
      return node;
    };
    return { id: prev.id, page, scrollTop: box.scrollTop };
  }

  override componentDidUpdate(_prev: Readonly<PageExitProps>, _state: unknown, leaving: Leaving | null) {
    if (leaving) leave(leaving);
  }

  override render() {
    const { id, underTop, children } = this.props;
    return (
      <div key={id} ref={this.page} className={styles.page} data-under-top={underTop || undefined}>
        {children}
      </div>
    );
  }
}

function leave({ id, page, scrollTop }: Leaving) {
  page.dataset.pageExit = id;
  page.ariaHidden = 'true';
  page.inert = true;
  // `inert` takes the focus away only in the next frame; Layout looks for a lost focus before that.
  if (page.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
  page.scrollTop = scrollTop;
  const exit = findRoute(`/${id}`)?.exit;
  const runs = exit ? startClip(gameClips[exit], page) : [];
  if (runs.length === 0) {
    const ease = FADE.tracks.find((t) => t.property === 'opacity')?.keyframes[0]?.easing;
    const a = playOnce(page, [{ opacity: 1 }, { opacity: 0 }], { duration: FADE.duration, easing: ease ?? 'linear' });
    if (a) runs.push(a);
  }
  // The clip starts in the frame that first draws the next page, every track at once; left pending, each track would start
  // only when the compositor has its layer ready, some frames later and apart.
  requestAnimationFrame((now) => {
    for (const a of runs) a.startTime = now;
  });
  void runsEnd(runs).then(() => page.remove());
}
