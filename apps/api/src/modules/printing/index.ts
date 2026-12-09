// Printers on the restaurant's network, and the agent program that prints for them.
//
// The agent connects out to us and asks for work, so nothing in the restaurant has to be
// reachable from the internet. A job it took but never answered for goes out again after
// a minute, marked DUPLICATE: a ticket printed twice is better than one never printed.
import {
  type AgentJob,
  agentJobsQuery,
  agentResultBody,
  idParams,
  menuQuery,
  type Printer,
  type Printing,
  type PrintLine,
  printerBody,
  printerUpdateBody,
} from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { AppError, found, unique } from '../../http/errors.ts';
import { asDevice, type DeviceAuth, publicRoute, staffRoute } from '../../http/routes.ts';
import { requireBranch } from '../../http/session.ts';
import type { EventHub } from '../events/index.ts';
import { emitEvent } from '../events/index.ts';
import { byDevice } from '../identity/index.ts';
import { queueJob } from '../kitchen/index.ts';

/** An agent that took a job and said nothing for this long has probably restarted. */
const SENT_TIMEOUT_SECONDS = 60;
const BATCH = 20;
const NAME_TAKEN = ['printers_name_key', 'name', 'There is already a printer with this name'] as const;

export function printingRoutes(app: FastifyInstance, deps: Deps, hub: EventHub) {
  staffRoute(app, deps, {
    method: 'GET',
    url: '/printers',
    access: 'any_staff',
    query: menuQuery,
    handler: async ({ tx, auth, query }): Promise<Printing> => {
      requireBranch(auth, query.branch_id);
      const printers = await tx
        .selectFrom('printers as p')
        .where('p.branch_id', '=', query.branch_id)
        .where('p.is_active', '=', true)
        .orderBy('p.name')
        .select([
          'p.id',
          'p.name',
          'p.address',
          'p.paper_mm',
          'p.station_id',
          sql<number>`(select count(*) from app.print_jobs j
            where j.printer_id = p.id and j.status in ('queued', 'sent'))::int`.as('waiting'),
          sql<number>`(select count(*) from app.print_jobs j
            where j.printer_id = p.id and j.status = 'failed')::int`.as('failed'),
          sql<string | null>`(select j.last_error from app.print_jobs j
            where j.printer_id = p.id and j.status = 'failed' order by j.updated_at desc limit 1)`.as('last_error'),
          sql<Date | null>`(select max(j.printed_at) from app.print_jobs j where j.printer_id = p.id)`.as(
            'last_printed_at',
          ),
        ])
        .execute();
      const agents = await tx
        .selectFrom('devices')
        .where('branch_id', '=', query.branch_id)
        .where('kind', '=', 'print_agent')
        .where('revoked_at', 'is', null)
        .orderBy('name')
        .select(['id', 'name', 'last_seen_at'])
        .execute();
      return {
        printers: printers.map((p) => ({
          ...p,
          paper_mm: p.paper_mm === 58 ? 58 : 80,
          last_printed_at: p.last_printed_at ? new Date(p.last_printed_at).toISOString() : null,
        })) satisfies Printer[],
        agents: agents.map((a) => ({ ...a, last_seen_at: a.last_seen_at?.toISOString() ?? null })),
      };
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/printers',
    access: 'settings.manage',
    body: printerBody,
    handler: async ({ tx, auth, body, audit, emit }) => {
      requireBranch(auth, body.branch_id);
      if (body.station_id) await requireStation(tx, body.station_id, body.branch_id);
      const printer = await unique(
        ...NAME_TAKEN,
        tx
          .insertInto('printers')
          .values({ ...body, restaurant_id: auth.restaurantId })
          .returning(['id', 'name'])
          .executeTakeFirstOrThrow(),
      );
      await audit({
        action: 'printer.added',
        entity_type: 'printer',
        entity_id: printer.id,
        branch_id: body.branch_id,
        after: body,
      });
      emit(body.branch_id, 'printing.changed', printer.id);
      return { id: printer.id };
    },
  });

  staffRoute(app, deps, {
    method: 'PATCH',
    url: '/printers/:id',
    access: 'settings.manage',
    params: idParams,
    body: printerUpdateBody,
    handler: async ({ tx, auth, params, body, audit, emit }) => {
      const before = await lockPrinter(tx, params.id);
      requireBranch(auth, before.branch_id);
      if (body.station_id) await requireStation(tx, body.station_id, before.branch_id);
      await unique(...NAME_TAKEN, tx.updateTable('printers').set(body).where('id', '=', params.id).execute());
      if (body.is_active === false) {
        // Nothing waits for a printer that is gone; the tickets are still on the screen.
        await tx
          .updateTable('print_jobs')
          .set({ status: 'failed', last_error: 'The printer was removed' })
          .where('printer_id', '=', params.id)
          .where('status', 'in', ['queued', 'sent'])
          .execute();
      }
      const { branch_id, ...shown } = before;
      await audit({
        action: body.is_active === false ? 'printer.removed' : 'printer.changed',
        entity_type: 'printer',
        entity_id: params.id,
        branch_id,
        before: shown,
        after: body.is_active === false ? null : { ...shown, ...body },
      });
      emit(branch_id, 'printing.changed', params.id);
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/printers/:id/test',
    access: 'settings.manage',
    params: idParams,
    handler: async ({ tx, auth, params, emit }) => {
      const printer = await lockPrinter(tx, params.id);
      requireBranch(auth, printer.branch_id);
      const width = printer.paper_mm === 58 ? 32 : 48;
      const lines: PrintLine[] = [
        { text: 'Test print', center: true, big: true, bold: true },
        { text: printer.name, center: true },
        { text: `${printer.paper_mm} mm paper`, right: printer.address },
        { rule: true },
        { text: '1234567890'.repeat(5).slice(0, width) },
        { text: 'If this line fits on one row, the paper width is right.' },
        { rule: true },
      ];
      await queueJob(tx, { ...printer, id: params.id }, 'test', params.id, lines);
      emit(printer.branch_id, 'printing.changed', params.id);
    },
  });

  // After the paper was changed or the printer plugged in again.
  staffRoute(app, deps, {
    method: 'POST',
    url: '/printers/:id/retry',
    access: 'any_staff',
    params: idParams,
    handler: async ({ tx, auth, params, emit }) => {
      const printer = await lockPrinter(tx, params.id);
      requireBranch(auth, printer.branch_id);
      await tx
        .updateTable('print_jobs')
        .set({ status: 'queued', last_error: null })
        .where('printer_id', '=', params.id)
        .where('status', '=', 'failed')
        .execute();
      emit(printer.branch_id, 'printing.changed', params.id);
    },
  });

  // ── The agent ─────────────────────────────────────────────────────────────

  publicRoute(app, {
    method: 'GET',
    url: '/print-agent/jobs',
    access: 'device',
    limit: { max: 600, by: byDevice },
    query: agentJobsQuery,
    handler: async ({ request, reply, query }) => {
      const deadline = Date.now() + query.wait * 1000;
      // Jobs taken for an agent that has hung up would only print a minute late, as duplicates.
      let gone = false;
      reply.raw.on('close', () => {
        gone = true;
      });
      for (;;) {
        if (gone) return { jobs: [] };
        const { jobs, branchId } = await asDevice(deps, request, async (tx, device) => ({
          jobs: await takeJobs(tx, requireAgent(device)),
          branchId: device.branch_id,
        }));
        const left = deadline - Date.now();
        if (jobs.length || left <= 0) return { jobs };
        // Woken by the branch's next event; also looks again now and then for jobs whose
        // agent went quiet.
        await hub.wait(branchId, Math.min(left, 5_000));
      }
    },
  });

  publicRoute(app, {
    method: 'POST',
    url: '/print-agent/jobs/:id/result',
    access: 'device',
    limit: { max: 600, by: byDevice },
    params: idParams,
    body: agentResultBody,
    handler: async ({ request, params, body }) => {
      await asDevice(deps, request, async (tx, device) => {
        requireAgent(device);
        const job = found(
          await tx
            .selectFrom('print_jobs')
            .where('id', '=', params.id)
            .where('branch_id', '=', device.branch_id)
            .select(['status'])
            .forUpdate()
            .executeTakeFirst(),
          'This job',
        );
        // A late answer for a job that went out again, or a repeat: the first word counts.
        if (job.status !== 'sent') return;
        await tx
          .updateTable('print_jobs')
          .set(
            body.ok
              ? { status: 'printed', printed_at: sql<Date>`now()`, last_error: null }
              : { status: 'failed', last_error: body.error ?? 'The printer did not answer' },
          )
          .where('id', '=', params.id)
          .execute();
        if (!body.ok) await emitEvent(tx, device.branch_id, 'printing.failed', params.id);
      });
      return null;
    },
  });
}

function requireAgent(device: DeviceAuth) {
  if (device.kind !== 'print_agent') {
    throw new AppError(403, 'NOT_A_PRINT_AGENT', 'Only a print agent may print.');
  }
  return device;
}

/**
 * Hands out what is waiting, oldest first. Two agents never get the same job. One that was
 * sent before and never answered goes out again as a duplicate.
 */
async function takeJobs(tx: Tx, device: DeviceAuth): Promise<AgentJob[]> {
  await tx.updateTable('devices').set({ last_seen_at: sql<Date>`now()` }).where('id', '=', device.device_id).execute();
  const rows = await tx
    .selectFrom('print_jobs as j')
    .innerJoin('printers as p', 'p.id', 'j.printer_id')
    .where('j.branch_id', '=', device.branch_id)
    .where('p.is_active', '=', true)
    .where((eb) =>
      eb.or([
        eb('j.status', '=', 'queued'),
        eb.and([
          eb('j.status', '=', 'sent'),
          eb('j.sent_at', '<', sql<Date>`now() - make_interval(secs => ${SENT_TIMEOUT_SECONDS})`),
        ]),
      ]),
    )
    .orderBy('j.created_at')
    .orderBy('j.id')
    .limit(BATCH)
    .select(['j.id', 'j.status', 'j.copy_no', 'j.attempts', 'j.payload', 'p.address', 'p.paper_mm'])
    .forUpdate('j')
    .skipLocked()
    .execute();
  if (!rows.length) return [];
  await tx
    .updateTable('print_jobs')
    .set({ status: 'sent', sent_at: sql<Date>`now()`, attempts: sql<number>`attempts + 1` })
    .where(
      'id',
      'in',
      rows.map((r) => r.id),
    )
    .execute();
  return rows.map((r) => ({
    id: r.id,
    address: r.address,
    paper_mm: r.paper_mm === 58 ? 58 : 80,
    // A reprint, or a job an agent took before without saying whether it printed.
    duplicate: r.copy_no > 1 || r.status === 'sent',
    lines: (r.payload as { lines: PrintLine[] }).lines,
  }));
}

async function lockPrinter(tx: Tx, id: string) {
  return found(
    await tx
      .selectFrom('printers')
      .where('id', '=', id)
      .where('is_active', '=', true)
      .select(['branch_id', 'restaurant_id', 'name', 'address', 'paper_mm', 'station_id'])
      .forUpdate()
      .executeTakeFirst(),
    'This printer',
  );
}

async function requireStation(tx: Tx, stationId: string, branchId: string) {
  found(
    await tx
      .selectFrom('kitchen_stations')
      .where('id', '=', stationId)
      .where('branch_id', '=', branchId)
      .where('is_active', '=', true)
      .select('id')
      .executeTakeFirst(),
    'This station',
  );
}
