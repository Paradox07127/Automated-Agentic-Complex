import { usageText } from '../../features/usage/load';

export const cpuText = usageText;

/** The number and its unit apart, for a readout that draws the unit small. */
export const cpuParts = (p: number | null): [string, string | undefined] => (p == null ? ['—', undefined] : [usageText(p).slice(0, -1), '%']);
export const memParts = (mb: number | null): [string, string | undefined] => (mb == null ? ['—', undefined] : mb >= 1024 ? [(mb / 1024).toFixed(1), 'GB'] : [String(Math.round(mb)), 'MB']);
export const memText = (mb: number | null): string => memParts(mb).filter(Boolean).join(' ');
