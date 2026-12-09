// Shared by the cashier's requests and the gateway's checks: lock a bill the way every
// transaction does, and free the table once nothing is left to pay.

import type { Tx } from '../../db/index.ts';
import { found } from '../../http/errors.ts';
import type { StaffContext } from '../../http/routes.ts';
import { requireBranch, type StaffAuth } from '../../http/session.ts';
import { endVisit, lockVisits } from '../floor/index.ts';
import { outstanding } from './payments.ts';
import { loadBills } from './read.ts';

/** Locks the bill's visit and then the bill, in the order every transaction uses. */
export async function lockBill(tx: Tx, auth: StaffAuth, id: string) {
  const row = found(
    await tx
      .selectFrom('bills')
      .where('id', '=', id)
      .where('status', '<>', 'draft')
      .select(['branch_id', 'table_session_id'])
      .executeTakeFirst(),
    'This bill',
  );
  requireBranch(auth, row.branch_id);
  const visit = row.table_session_id
    ? ((await lockVisits(tx, auth, [row.table_session_id])).visits.get(row.table_session_id) ?? null)
    : null;
  await tx.selectFrom('bills').where('id', '=', id).select('id').forUpdate().execute();
  const bill = found((await loadBills(tx, { ids: [id] }))[0], 'This bill');
  return { bill, visit, branchId: row.branch_id };
}

/** Everything billed and paid: the party has gone, the table is free. The visit must be locked. */
export async function closeIfSettled(
  { tx, auth, emit }: Pick<StaffContext, 'tx' | 'auth' | 'emit'>,
  visit: { id: string; branch_id: string; status: string },
) {
  if (visit.status !== 'open' && visit.status !== 'billing') return false;
  const left = await outstanding(tx, visit.id);
  if (left.unbilledItems > 0 || left.duePaise > 0 || left.waiting > 0) return false;
  const calls = await endVisit(tx, visit.id, 'closed', auth.staffId);
  emit(visit.branch_id, 'session.closed', visit.id, visit.id);
  for (const call of calls) emit(visit.branch_id, 'service.resolved', call.id, call.visitId);
  return true;
}
