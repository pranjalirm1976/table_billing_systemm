// The steps of the first-day checklist and how to read it; shared by the home screen and
// the checklist page.
import type { Setup, SetupStep } from '@pos/contracts';
import { api } from '@pos/ui';
import { useQuery } from '@tanstack/react-query';
import { useBranchId } from './data.ts';

export const SETUP_STEPS: Record<SetupStep, { title: string; text: string; to?: string; action?: string }> = {
  business: {
    title: 'Business details',
    text: 'Address, phone and FSSAI licence number, printed on every bill.',
    to: '/settings',
    action: 'Open settings',
  },
  gst: {
    title: 'GST',
    text: 'Your GSTIN, so bills are tax invoices. Not registered? Say so below.',
    to: '/settings/taxes',
    action: 'Add GSTIN',
  },
  menu: {
    title: 'Menu',
    text: 'Add dishes one by one, or import the spreadsheet you already have.',
    to: '/menu',
    action: 'Open menu',
  },
  tables: {
    title: 'Tables',
    text: 'One line of labels, like 1 to 12, is enough to start.',
    to: '/settings/tables',
    action: 'Add tables',
  },
  staff: {
    title: 'Staff with a PIN',
    text: 'Waiters and cashiers sign in on shared devices with a 4-digit PIN.',
    to: '/staff',
    action: 'Add people',
  },
  device: {
    title: 'A till or waiter phone',
    text: 'Any phone, tablet or computer with a browser. Connect it with a code.',
    to: '/settings',
    action: 'Connect a device',
  },
  payments: {
    title: 'UPI for payments',
    text: 'Your UPI ID, so the till shows a QR for the exact amount.',
    to: '/settings',
    action: 'Add UPI ID',
  },
  printer: {
    title: 'Printer',
    text: 'Bills and kitchen slips on a thermal printer. You can bill without one.',
    to: '/settings/printers',
    action: 'Add a printer',
  },
  qr: {
    title: 'QR ordering',
    text: 'Guests order from their phone at the table, and a waiter approves.',
    to: '/settings/qr',
    action: 'Set up QR',
  },
  backup_internet: {
    title: 'Backup internet',
    text: 'Keep a 4G router or a phone hotspot ready. It covers most outages.',
  },
  first_order: {
    title: 'First order',
    text: 'Open a table on the floor and add a dish.',
    to: '/',
    action: 'Open the floor',
  },
  first_bill: {
    title: 'First bill',
    text: 'Bill that table and take the payment. Then you are ready.',
    to: '/',
    action: 'Open the floor',
  },
};

export function useSetup(enabled = true) {
  const branchId = useBranchId();
  return useQuery({
    queryKey: ['setup'],
    enabled,
    queryFn: () => api.get<Setup>(`/setup?branch_id=${branchId}`),
  });
}
