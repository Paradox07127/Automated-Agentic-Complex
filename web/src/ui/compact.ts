import { createContext, useContext } from 'react';

/** Inside SRowCompactScope: the narrow column's rows, where a control given no size takes its smallest one. */
export const CompactCtx = createContext(false);

export const useCompact = () => useContext(CompactCtx);

/** The size a button takes here when it is given none; a compact row's is still xs. */
export const BtnSizeCtx = createContext<'md' | 'sm'>('md');
