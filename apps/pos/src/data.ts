// What several screens load. Live events name these keys, see live.ts.
import type { Floor, Menu, Station, TaxGroup } from '@pos/contracts';
import { api } from '@pos/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCan, useMe } from './session.ts';

export function useBranchId(): string {
  return useMe().branches[0]?.id ?? '';
}

export function useMenu() {
  const branchId = useBranchId();
  return useQuery({ queryKey: ['menu'], queryFn: () => api.get<Menu>(`/menu?branch_id=${branchId}`) });
}

export function useFloor() {
  const branchId = useBranchId();
  return useQuery({ queryKey: ['floor'], queryFn: () => api.get<Floor>(`/branches/${branchId}/floor`) });
}

export function useStations() {
  const branchId = useBranchId();
  return useQuery({
    queryKey: ['stations'],
    queryFn: async () => (await api.get<{ stations: Station[] }>(`/kitchen/stations?branch_id=${branchId}`)).stations,
  });
}

export function useTaxGroups() {
  const can = useCan();
  return useQuery({
    queryKey: ['tax-groups'],
    enabled: can('menu.manage'),
    queryFn: async () => (await api.get<{ tax_groups: TaxGroup[] }>('/tax-groups')).tax_groups,
  });
}

/** The own change is shown at once, without waiting for the event to come back. */
export function useRefresh(...keys: string[]) {
  const client = useQueryClient();
  return () => Promise.all(keys.map((key) => client.invalidateQueries({ queryKey: [key] })));
}
