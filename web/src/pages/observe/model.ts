import type { AppTime } from '../../domain';

/** The three apps used longest today, which get category colours 1–3; 其他 is agentd's own rest bucket. */
export const topApps = (apps: AppTime[]) => apps.filter((a) => a.app !== '其他').sort((a, b) => b.seconds - a.seconds).slice(0, 3).map((a) => a.app);
