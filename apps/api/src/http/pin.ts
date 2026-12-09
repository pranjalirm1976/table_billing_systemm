import type { Permission } from '@pos/contracts';
import { sql } from 'kysely';
import type { Tx } from '../db/index.ts';
import { writeAudit } from '../modules/audit/index.ts';
import type { Deps } from './context.ts';
import { AppError } from './errors.ts';
import { checkPin } from './secrets.ts';

const MAX_TRIES = 5;
const LOCK_MINUTES = 5;

/** The people who can use a PIN in this branch. */
export const staffWithPin = (tx: Tx, branchId: string) =>
  tx
    .selectFrom('staff_members as s')
    .innerJoin('roles as r', 'r.id', 's.role_id')
    .where('s.status', '=', 'active')
    .where('s.pin_hash', 'is not', null)
    .where((eb) =>
      eb.or([
        eb('r.key', '=', 'owner'),
        eb.exists(
          eb
            .selectFrom('staff_branches as sb')
            .whereRef('sb.staff_id', '=', 's.id')
            .where('sb.branch_id', '=', branchId)
            .select('sb.staff_id'),
        ),
      ]),
    );

/** Those of them who may confirm something for a colleague. */
export const approvers = (tx: Tx, branchId: string, permission: Permission) =>
  staffWithPin(tx, branchId).where((eb) =>
    eb.exists(
      eb
        .selectFrom('role_permissions as p')
        .whereRef('p.role_id', '=', 'r.id')
        .where('p.permission_key', '=', permission)
        .select('p.role_id'),
    ),
  );

/**
 * Checks a PIN and counts the failures. The caller has to commit whatever the answer is,
 * so it must not throw in the same transaction.
 */
export async function tryPin(
  tx: Tx,
  deps: Deps,
  place: { branchId: string; deviceId: string; ip: string },
  people: ReturnType<typeof staffWithPin>,
  input: { staff_id: string; pin: string },
): Promise<'correct' | 'wrong' | 'locked'> {
  const staff = await people
    .where('s.id', '=', input.staff_id)
    .select([
      's.id',
      's.display_name',
      's.pin_hash',
      's.pin_failed_count',
      sql<boolean>`s.pin_locked_until > now()`.as('locked'),
    ])
    .modifyEnd(sql`for update of s`) // attempts count one after another, even when sent together
    .executeTakeFirst();
  if (!staff?.pin_hash) return 'wrong';
  if (staff.locked) return 'locked';

  if (await checkPin(staff.pin_hash, input.pin, deps.config.PIN_PEPPER)) {
    await tx
      .updateTable('staff_members')
      .set({ pin_failed_count: 0, pin_locked_until: null })
      .where('id', '=', staff.id)
      .execute();
    return 'correct';
  }

  const failures = staff.pin_failed_count + 1;
  const lock = failures >= MAX_TRIES;
  await tx
    .updateTable('staff_members')
    .set({
      pin_failed_count: lock ? 0 : failures,
      pin_locked_until: lock ? sql<Date>`now() + make_interval(mins => ${LOCK_MINUTES}::int)` : null,
    })
    .where('id', '=', staff.id)
    .execute();
  if (lock) {
    await writeAudit(tx, {
      actor_type: 'system',
      device_id: place.deviceId,
      branch_id: place.branchId,
      action: 'staff.pin_locked',
      entity_type: 'staff_member',
      entity_id: staff.id,
      after: { name: staff.display_name },
      ip: place.ip,
    });
  }
  return lock ? 'locked' : 'wrong';
}

/** For a colleague's approval a wrong PIN is 403: 401 would sign out the person asking. */
export const pinProblem = (outcome: 'wrong' | 'locked', status = 401) =>
  outcome === 'locked'
    ? new AppError(423, 'PIN_LOCKED', `Too many wrong PINs. Try again in ${LOCK_MINUTES} minutes.`)
    : new AppError(status, 'WRONG_PIN', 'This PIN is wrong.');
