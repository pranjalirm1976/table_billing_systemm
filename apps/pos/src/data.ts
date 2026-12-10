// What several screens load. Live events name these keys, see follow.ts.
import type {
  Approver,
  BillPreview,
  CashShift,
  Floor,
  Inbox,
  KitchenBoard,
  Menu,
  OrderHistory,
  Printing,
  QrOrdering,
  SessionBills,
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

export function useApprovers(
  enabled: boolean,
  permission: 'orders.cancel_any' | 'bills.discount' | 'payments.refund' = 'orders.cancel_any',
) {
  const branchId = useBranchId();
  return useQuery({
    queryKey: ['approvers', permission],
    enabled,
    queryFn: async () =>
      (await api.get<{ approvers: Approver[] }>(`/branches/${branchId}/approvers?permission=${permission}`)).approvers,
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

/** The tickets of one station, or of all when `stationId` is empty. */
export function useKitchen(stationId = '') {
  const branchId = useBranchId();
  return useQuery({
    queryKey: ['kitchen', stationId],
    queryFn: () =>
      api.get<KitchenBoard>(`/kitchen/tickets?branch_id=${branchId}${stationId ? `&station_id=${stationId}` : ''}`),
    staleTime: 0,
    // Events bring every change. This only repairs a screen that missed one, 12 hours a day.
    refetchInterval: 60_000,
  });
}

/** Printers, what waits for them, and whether the print agent is connected. */
export function usePrinters(enabled = true) {
  const branchId = useBranchId();
  return useQuery({
    queryKey: ['printers'],
    enabled,
    queryFn: () => api.get<Printing>(`/printers?branch_id=${branchId}`),
    // A printed job makes no event, and the agent's last visit changes on its own.
    refetchInterval: 30_000,
  });
}

/** The bills of a visit, what they still lack, and what is not billed yet. */
export function useSessionBills(visitId: string, enabled = true) {
  return useQuery({
    queryKey: ['bills', visitId],
    enabled,
    queryFn: () => api.get<SessionBills>(`/sessions/${visitId}/bills`),
    staleTime: 0,
  });
}

/** What "Bill" would issue now: the total on the button is the total on the paper. */
export function useBillPreview(visitId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['bill-preview', visitId],
    enabled,
    queryFn: () => api.post<BillPreview>(`/sessions/${visitId}/bill-preview`, {}),
    staleTime: 0,
    retry: false,
  });
}

/** The cash drawer of this device, if a shift is open. */
export function useShift(enabled = true) {
  return useQuery({
    queryKey: ['shift'],
    enabled,
    queryFn: async () => (await api.get<{ shift: CashShift | null }>('/shifts/current')).shift,
  });
}

/** The payment gateway the till uses for UPI, or null for the restaurant's own UPI ID. */
export function useGateway() {
  return useQuery({
    queryKey: ['payment-gateway'],
    queryFn: () => api.get<{ provider: string | null }>('/payment-gateway'),
    staleTime: 5 * 60_000,
  });
}

/**
 * The restaurant's business day, as the server counts it: it ends at the branch's day start
 * (04:00 unless changed), not at midnight. Restaurants are in India, so the clock is IST.
 */
export function businessDate(dayStart: string, now = new Date()): string {
  const [hours = 0, minutes = 0] = dayStart.split(':').map(Number);
  const shifted = new Date(now.getTime() - (hours * 60 + minutes) * 60_000);
  return shifted.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}
export function useBusinessDate(): string {
  return businessDate(useMe().branches[0]?.business_day_start ?? '04:00');
}
/** A date `days` later (or earlier) than `iso`, both YYYY-MM-DD. */
export function addDays(iso: string, days: number): string {
  const [y = 1970, m = 1, d = 1] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}
