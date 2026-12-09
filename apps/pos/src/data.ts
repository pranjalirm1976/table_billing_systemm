// What several screens load. Live events name these keys, see follow.ts.
import type {
  Approver,
  Floor,
  Inbox,
  Menu,
  OrderHistory,
  QrOrdering,
  StaffOrder,
  Station,
  TaxGroup,
} from '@pos/contracts';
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

export function useInbox(enabled = true) {
  const branchId = useBranchId();
  return useQuery({
    queryKey: ['orders'],
    enabled,
    queryFn: () => api.get<Inbox>(`/branches/${branchId}/orders`),
  });
}

export function useVisitOrders(visitId: string) {
  return useQuery({
    queryKey: ['visit', visitId],
    queryFn: async () => (await api.get<{ orders: StaffOrder[] }>(`/sessions/${visitId}`)).orders,
  });
}

export function useQrOrdering() {
  const branchId = useBranchId();
  return useQuery({
    queryKey: ['qr'],
    queryFn: () => api.get<QrOrdering>(`/branches/${branchId}/qr-ordering`),
    // A till that loses its connection, or a pause that ends, makes no event.
    staleTime: 0,
    refetchInterval: 20_000,
  });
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

/** The dishes sold most in the last two weeks, best first. */
export function usePopular() {
  const branchId = useBranchId();
  return useQuery({
    queryKey: ['popular'],
    queryFn: async () => (await api.get<{ dish_ids: string[] }>(`/branches/${branchId}/popular-dishes`)).dish_ids,
    staleTime: 30 * 60_000,
  });
}

export function useApprovers(enabled: boolean) {
  const branchId = useBranchId();
  return useQuery({
    queryKey: ['approvers'],
    enabled,
    queryFn: async () => (await api.get<{ approvers: Approver[] }>(`/branches/${branchId}/approvers`)).approvers,
  });
}

/** One business day's orders, newest first. Without a date: today. */
export function useHistory(date?: string) {
  const branchId = useBranchId();
  return useQuery({
    queryKey: ['history', date ?? 'today'],
    queryFn: () => api.get<OrderHistory>(`/branches/${branchId}/orders/history${date ? `?date=${date}` : ''}`),
  });
}
