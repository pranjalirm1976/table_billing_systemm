import type { BranchEvent } from '@pos/contracts';
import type { Tx } from '../../db/index.ts';

export const BATCH = 500;

export async function currentSeq(tx: Tx, branchId: string): Promise<number> {
  const row = await tx
    .selectFrom('branch_event_counters')
    .where('branch_id', '=', branchId)
    .select('last_seq')
    .executeTakeFirst();
  return Number(row?.last_seq ?? 0);
}

/**
 * Events after `after`, at most one batch. `reset` means the client must load everything
 * again, because some of the events it missed have already been deleted.
 */
export async function readEvents(
  tx: Tx,
  branchId: string,
  after: number,
): Promise<{ reset: boolean; last_seq: number; events: (BranchEvent & { table_session_id: string | null })[] }> {
  const lastSeq = await currentSeq(tx, branchId);
  if (after === lastSeq) return { reset: false, last_seq: lastSeq, events: [] };
  const rows = await tx
    .selectFrom('domain_events')
    .where('branch_id', '=', branchId)
    .where('seq', '>', String(after))
    .where('seq', '<=', String(lastSeq))
    .orderBy('seq')
    .limit(BATCH)
    .select(['seq', 'type', 'entity_id', 'table_session_id', 'payload'])
    .execute();
  const events = rows.map((row) => ({ ...row, seq: Number(row.seq) }));
  if (events[0]?.seq !== after + 1) return { reset: true, last_seq: lastSeq, events: [] };
  return { reset: false, last_seq: events.at(-1)?.seq ?? lastSeq, events };
}
