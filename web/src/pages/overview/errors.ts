import { isPluginOff } from '../../shell/plugins';

/** A read of a route whose plug-in agentd does not run (yet) answers `none`: the page shows nothing for it. */
export const orNone = <T>(read: Promise<T>, none: T): Promise<T> =>
  read.catch((e: unknown) => {
    if (isPluginOff(e)) return none;
    throw e;
  });
