import { useEffect, useRef } from 'react';
import type { MocapPicture } from '../../bridge';

const chain = (...joints: number[]) => joints.slice(1).map((b, i) => [joints[i]!, b] as const);
/** The body model's joints (InstantHMR's 70): nose, eyes, ears, then the limbs left and right, both hands and the neck. */
const BONES = [
  ...chain(3, 1, 0, 2, 4), ...chain(0, 69), ...chain(62, 7, 5, 69, 6, 8, 41), ...chain(5, 9, 10, 6),
  ...chain(9, 11, 13, 17, 15), ...chain(10, 12, 14, 20, 18),
];
/** A hand's joints are four to a finger from its tip, the wrist after them. */
const FINGERS = [21, 42].flatMap((hand) => [0, 4, 8, 12, 16].flatMap((f) => chain(hand + 20, hand + f + 3, hand + f + 2, hand + f + 1, hand + f)));

/** The followed picture with the skeleton read from it; what the picture does not show, and is guessed, is dashed. */
export function MocapView({ picture, label, className }: { picture: MocapPicture; label: string; className?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  // It comes in above the key that started it.
  useEffect(() => {
    canvas.current?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  useEffect(() => {
    const image = new Image();
    image.onload = () => {
      const context = canvas.current?.getContext('2d');
      if (!context) return;
      const { naturalWidth: w, naturalHeight: h } = image, dots = 2;
      Object.assign(context.canvas, { width: w * dots, height: h * dots });
      context.scale(dots, dots);
      context.drawImage(image, 0, 0);
      const at = (k: number) => picture.joints[k]!;
      const lines = (bones: (readonly [number, number])[], width: number) => {
        for (const [seen, colour] of [[0, '#FFFFFF'], [1, '#FFF100']] as const) {
          context.beginPath();
          for (const [a, b] of bones) {
            if ((at(a)[2] && at(b)[2]) !== seen) continue;
            context.moveTo(at(a)[0] * w, at(a)[1] * h);
            context.lineTo(at(b)[0] * w, at(b)[1] * h);
          }
          context.setLineDash(seen ? [] : [width * 2, width * 2]);
          for (const [line, stroke] of [[width + 2, '#101214'], [width, colour]] as const) {
            context.lineWidth = line;
            context.strokeStyle = stroke;
            context.stroke();
          }
        }
      };
      context.lineCap = context.lineJoin = 'round';
      if (picture.joints.length) {
        const width = Math.max(w, h) / 200;
        lines(FINGERS, width / 2);
        lines(BONES, width);
      }
    };
    image.src = 'data:image/jpeg;base64,' + picture.jpeg;
    return () => { image.onload = null; };
  }, [picture]);
  return <canvas ref={canvas} role="img" aria-label={label} className={className} />;
}
