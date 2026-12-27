import { createContext, useContext } from 'react';

/** Inside SRowCompactScope: the narrow column's rows, where a control given no size takes its smallest one. */
export const CompactCtx = createContext(false);

export const useCompact = () => useContext(CompactCtx);

/** Where a row's description goes. row: in it on one line, or in the page's foot line; under: whole, under the row; tip: in its ⓘ. */
export const DescCtx = createContext<'row' | 'under' | 'tip'>('row');

/** The size a button takes here when it is given none; a compact row's is still xs. */
export const BtnSizeCtx = createContext<'md' | 'sm'>('md');
