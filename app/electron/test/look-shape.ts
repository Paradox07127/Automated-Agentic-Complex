import effects from '../../../protocol/C3-host-ipc/messages/effects.json' with { type: 'json' };
import setRender from '../../../protocol/C3-host-ipc/messages/c2a/set_render.json' with { type: 'json' };

const REFS: Record<string, Shape> = { '../effects.json': effects };
type Shape = { $ref?: string; type?: string; enum?: unknown[]; properties?: Record<string, unknown>; minimum?: number; maximum?: number };
const shapeOf = (s: Shape): Shape => (s.$ref ? REFS[s.$ref]! : s);
const fits = (v: unknown, s: Shape): boolean => (s.enum ? s.enum.includes(v)
  : s.properties ? Object.entries(v as object).every(([k, x]) => Object.hasOwn(s.properties!, k) && fits(x, shapeOf(s.properties![k] as Shape)))
    : typeof v === (s.type === 'integer' ? 'number' : s.type) && !(s.type === 'integer' && !Number.isInteger(v))
      && !((v as number) < (s.minimum ?? -Infinity)) && !((v as number) > (s.maximum ?? Infinity)));

/** Whether the renderer takes these `set_render` groups: it refuses a whole message, and a start, for one value it does not know. */
export const takesLook = (look: Record<string, unknown>): boolean => fits(look, setRender);
