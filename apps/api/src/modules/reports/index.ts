// Reports, the owner's dashboard, and guests' feedback. Reads any table, writes only feedback.
import { dashboardQuery, feedbackBody, type Report, reportParams, reportQuery } from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import type { Deps } from '../../http/context.ts';
import { AppError } from '../../http/errors.ts';
import { guestRoute, staffRoute } from '../../http/routes.ts';
import { requireBranch } from '../../http/session.ts';
import { requireFeature } from '../tenancy/index.ts';
import { loadDashboard } from './dashboard.ts';
import { buildReport } from './queries.ts';

export function reportRoutes(app: FastifyInstance, deps: Deps) {
  staffRoute(app, deps, {
    method: 'GET',
    url: '/reports/:name',
    access: 'reports.view',
    params: reportParams,
    query: reportQuery,
    handler: async ({ tx, auth, params, query, reply }) => {
      requireBranch(auth, query.branch_id);
      // Every plan has the sales and the GST report: tax records are never held back.
      if (params.name !== 'sales' && params.name !== 'gst') await requireFeature(tx, 'all_reports');
      const report = await buildReport(tx, params.name, { branchId: query.branch_id, from: query.from, to: query.to });
      if (query.format === 'json') return report;
      const name = `${report.name}-${report.from}-to-${report.to}.csv`;
      reply.type('text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${name}"`);
      return Buffer.from(toCsv(report), 'utf8');
    },
  });

  staffRoute(app, deps, {
    method: 'GET',
    url: '/dashboard',
    access: 'dashboard.view',
    query: dashboardQuery,
    handler: async ({ tx, auth, query }) => {
      requireBranch(auth, query.branch_id);
      return loadDashboard(tx, query.branch_id);
    },
  });

  guestRoute(app, deps, {
    method: 'POST',
    url: '/public/feedback',
    limit: 10,
    body: feedbackBody,
    handler: async ({ tx, guest, body }) => {
      const visit = await tx
        .selectFrom('table_sessions')
        .where('id', '=', guest.table_session_id ?? '00000000-0000-0000-0000-000000000000')
        .select(['id', 'status'])
        .executeTakeFirst();
      // Feedback is about a visit that has ended: the guest has eaten and paid.
      if (visit?.status !== 'closed') {
        throw new AppError(409, 'VISIT_NOT_OVER', 'You can rate your visit once the bill is settled.');
      }
      const saved = await tx
        .insertInto('feedback')
        .values({
          restaurant_id: guest.restaurant_id,
          branch_id: guest.branch_id,
          table_session_id: visit.id,
          guest_session_id: guest.guest_session_id,
          rating: body.rating,
          comment: body.comment || null,
        })
        .onConflict((oc) => oc.columns(['table_session_id', 'guest_session_id']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (!saved) throw new AppError(409, 'FEEDBACK_GIVEN', 'You have already rated this visit. Thank you!');
      return { thanks: true };
    },
  });
}

/**
 * Spreadsheet programs read UTF-8 with a byte order mark. Money in rupees with two decimals.
 * A cell that starts like a formula is quoted, so a guest's comment cannot run in Excel.
 */
export function toCsv(report: Report): string {
  const quote = (value: string) => {
    const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
    return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
  };
  const lines: string[] = [quote(`${report.title}, ${report.branch}, ${report.from} to ${report.to}`)];
  for (const s of report.sections) {
    lines.push('', quote(s.title));
    lines.push(s.columns.map((col) => quote(col.label + (col.kind === 'paise' ? ' (Rs)' : ''))).join(','));
    for (const row of [...s.rows, ...(s.total ? [s.total] : [])]) {
      lines.push(
        s.columns
          .map((col) => {
            const v = row[col.key];
            if (v === null || v === undefined) return '';
            if (col.kind === 'paise') return (Number(v) / 100).toFixed(2);
            return typeof v === 'number' ? String(v) : quote(v);
          })
          .join(','),
      );
    }
  }
  return `﻿${lines.join('\r\n')}\r\n`;
}
