import { useMemo } from 'react';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { getBridge, type SettingSchema, type SettingsSnapshot, type SettingValue } from '../bridge';

/** The rows by id, readable also when config.json is not. */
export const SCHEMA_QUERY = {
  queryKey: ['settings', 'schema'],
  queryFn: async (): Promise<Record<string, SettingSchema>> => Object.fromEntries((await getBridge().settings.schema()).map((r) => [r.id, r])),
  refetchOnWindowFocus: false,
};

/** The one cache entry for `settings.read`; rejects when config.json cannot be read. */
export const SAVED_QUERY = {
  queryKey: ['settings', 'saved'],
  queryFn: (): Promise<SettingsSnapshot> => getBridge().settings.read(),
  refetchOnWindowFocus: false,
};

const savedOf = (s: SettingsSnapshot) => s.saved;

/** Every saved value; unread stays apart from unset. */
export const useSavedSettings = () => useQuery({ ...SAVED_QUERY, select: savedOf });

/** The rows and what is saved of them; either read failing fails both. */
export function useNative(enabled = true) {
  const rows = useQuery({ ...SCHEMA_QUERY, enabled });
  const read = useQuery({ ...SAVED_QUERY, enabled });
  const data = useMemo(() => rows.data && read.data && { rows: rows.data, ...read.data }, [rows.data, read.data]);
  const isError = rows.isError || read.isError;
  return {
    data,
    isError,
    error: rows.error ?? read.error,
    status: isError ? 'error' as const : data ? 'success' as const : 'pending' as const,
    isFetching: rows.isFetching || read.isFetching,
    refetch: () => Promise.all([rows.refetch(), read.refetch()]),
  };
}

const mergeSaved = (client: QueryClient, changes: Record<string, SettingValue>) =>
  void client.setQueryData<SettingsSnapshot>(SAVED_QUERY.queryKey, (s) => s && { ...s, saved: { ...s.saved, ...changes } });

/** Saves rows for every reader: the shell pushes `settings.onChange` only for changes made outside the pages. */
export async function writeSettings(client: QueryClient, changes: Record<string, SettingValue>) {
  const reply = await getBridge().settings.save(changes);
  if (!reply.error) mergeSaved(client, { ...changes, ...reply.values });
  return reply;
}
