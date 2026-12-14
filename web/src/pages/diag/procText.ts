import { usageText } from '../../features/usage/load';

export const cpuText = usageText;
export const memText = (mb: number | null): string => (mb == null ? '—' : mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);

/** The number and its unit apart, for a readout that draws the unit small. */
export const cpuParts = (p: number | null): [string, string | undefined] => (p == null ? ['—', undefined] : [usageText(p).slice(0, -1), '%']);
export const memParts = (mb: number | null): [string, string | undefined] => (mb == null ? ['—', undefined] : mb >= 1024 ? [(mb / 1024).toFixed(1), 'GB'] : [String(Math.round(mb)), 'MB']);
