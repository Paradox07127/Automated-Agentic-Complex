import { useQuery } from '@tanstack/react-query';
import { get } from '../bridge/agentd';
import type { WireBlacklist } from '../domain/wire';

export const BLACKLIST_KEY = ['blacklist'] as const;

export const useBlacklist = () => useQuery({ queryKey: BLACKLIST_KEY, queryFn: () => get<WireBlacklist>('/blacklist'), refetchOnWindowFocus: false });
