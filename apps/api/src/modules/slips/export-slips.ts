import type { Response } from 'express';
import ExcelJS from 'exceljs';
import type { Pool, PoolClient } from 'pg';
import QueryStream from 'pg-query-stream';
import PDFDocument from 'pdfkit';
import { AppError } from '../../lib/errors.ts';
import type { AuditTrail } from '../auth/account.ts';
import { slipWhere, writeSlipAudit, type SlipFilters } from './finance.ts';

const EXPORT_CAP = 100_000;
const MAX_EXPORTS = 2;
const MONEY = 'FM999999999990.00';

let exportsInFlight = 0;

type ExportRow = {
  business_date: string;
  uploaded_at: string;
  driver_name: string;
  vehicle: string;
  fuel_type: string;
  amount: string;
  litres: string;
  slip_number: string;
  status: string;
  voided: string;
};

const HEADERS = [
  'business_date',
  'uploaded_at',
  'driver',
  'vehicle',
  'fuel_type',
  'amount',
  'litres',
  'slip_number',
  'status',
  'voided',
] as const;

/**
 * WHY: a cell that starts with =, +, - or @ is a formula when Excel opens the file.
 * A slip number of =CMD() would run on a finance laptop. A leading quote makes the cell text.
 * The quote is visible, which is the trade-off for not executing the text.
 */
export function neutraliseSpreadsheetText(value: string): string {
  if (value.length === 0) {
    return value;
  }
  const first = value[0];
  if (first === '=' || first === '+' || first === '-' || first === '@') {
    return `'${value}`;
  }
  return value;
}

function acquireExport(): boolean {
  if (exportsInFlight >= MAX_EXPORTS) {
    return false;
  }
  exportsInFlight += 1;
  return true;
}

function releaseExport(): void {
  exportsInFlight = Math.max(0, exportsInFlight - 1);
}

function exportSelect(where: string): string {
  return `SELECT s.business_date::text AS business_date,
                 to_char(s.uploaded_at AT TIME ZONE 'Africa/Johannesburg', 'YYYY-MM-DD HH24:MI') AS uploaded_at,
                 driver.name AS driver_name,
                 coalesce(vehicle.registration, '') AS vehicle,
                 s.fuel_type::text AS fuel_type,
                 trim(to_char(s.amount, '${MONEY}')) AS amount,
                 CASE WHEN s.litres IS NULL THEN '' ELSE trim(to_char(s.litres, 'FM999990.00')) END AS litres,
                 coalesce(s.slip_number, '') AS slip_number,
                 s.status::text AS status,
                 CASE WHEN s.voided_at IS NULL THEN 'no' ELSE 'yes' END AS voided
          FROM fuel_slips AS s
          JOIN users AS driver ON driver.id = s.driver_id
          LEFT JOIN vehicles AS vehicle ON vehicle.id = s.vehicle_id
          WHERE ${where}
          ORDER BY s.uploaded_at DESC, s.id DESC
          LIMIT ${EXPORT_CAP}`;
}

function csvCell(value: string): string {
  const safe = neutraliseSpreadsheetText(value);
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function rowCells(row: ExportRow): string[] {
  return [
    row.business_date,
    row.uploaded_at,
    row.driver_name,
    row.vehicle,
    row.fuel_type,
    row.amount,
    row.litres,
    row.slip_number,
    row.status,
    row.voided,
  ];
}

function fileStamp(now: Date): string {
  const shifted = new Date(now.getTime() + 2 * 60 * 60 * 1000);
  const part = (value: number): string => value.toString().padStart(2, '0');
  return `${shifted.getUTCFullYear()}${part(shifted.getUTCMonth() + 1)}${part(shifted.getUTCDate())}-${part(shifted.getUTCHours())}${part(shifted.getUTCMinutes())}`;
}

async function beginExportClient(pool: Pool): Promise<PoolClient> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL statement_timeout = '30s'");
    return client;
  } catch (error) {
    client.release();
    throw error;
  }
}

async function finishClient(client: PoolClient, failed: boolean): Promise<void> {
  try {
    await client.query(failed ? 'ROLLBACK' : 'COMMIT');
  } finally {
    client.release();
  }
}

async function filteredCount(client: PoolClient, filters: SlipFilters): Promise<number> {
  const params: unknown[] = [];
  const where = slipWhere(filters, params);
  const result = await client.query<{ count: number }>(
    `SELECT count(s.id)::int AS count
     FROM fuel_slips AS s
     WHERE ${where}`,
    params,
  );
  return Number(result.rows[0]?.count ?? 0);
}

/**
 * WHY: two exports at once is the cap. A third would hold another connection for up to 30 seconds
 * and stall the pool of 20 that drivers use to upload. The timeout is set on this client only.
 * Amounts stay decimal text from to_char. Summing them in JavaScript would be a second, wrong total.
 */
export async function sendSlipExport(
  pool: Pool,
  res: Response,
  format: 'csv' | 'xlsx' | 'pdf',
  filters: SlipFilters,
  actor: { id: string; role: string },
  trail: AuditTrail,
): Promise<void> {
  if (!acquireExport()) {
    throw new AppError(
      'EXPORT_BUSY',
      429,
      'Two exports are already running. Try again in a moment.',
    );
  }
  let client: PoolClient | undefined;
  let failed = true;
  try {
    client = await beginExportClient(pool);
    const count = await filteredCount(client, filters);
    if (count > EXPORT_CAP) {
      throw new AppError(
        'EXPORT_TOO_LARGE',
        413,
        'Narrow the dates. An export can include 100000 slips at most.',
      );
    }
    const params: unknown[] = [];
    const where = slipWhere(filters, params);
    const stamp = fileStamp(new Date());
    res.setHeader('Cache-Control', 'no-store');
    if (format === 'pdf') {
      const summary = await readSummary(client, where, params);
      await finishClient(client, false);
      client = undefined;
      failed = false;
      await auditExport(pool, format, filters, count, actor, trail);
      await writePdf(res, summary, filters, stamp);
      return;
    }
    const stream = client.query(new QueryStream(exportSelect(where), params));
    let written = 0;
    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="fuel-slips-${stamp}.csv"`);
      res.write('\uFEFF');
      res.write(`${HEADERS.join(',')}\n`);
      for await (const row of stream as AsyncIterable<ExportRow>) {
        res.write(`${rowCells(row).map(csvCell).join(',')}\n`);
        written += 1;
      }
      await finishClient(client, false);
      client = undefined;
      failed = false;
      await auditExport(pool, format, filters, written, actor, trail);
      res.end();
      return;
    } else {
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      res.setHeader('Content-Disposition', `attachment; filename="fuel-slips-${stamp}.xlsx"`);
      const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
        stream: res,
        useSharedStrings: false,
      });
      const sheet = workbook.addWorksheet('Slips');
      sheet.addRow([...HEADERS]).commit();
      for await (const row of stream as AsyncIterable<ExportRow>) {
        sheet.addRow(rowCells(row).map(neutraliseSpreadsheetText)).commit();
        written += 1;
      }
      await finishClient(client, false);
      client = undefined;
      failed = false;
      await auditExport(pool, format, filters, written, actor, trail);
      await workbook.commit();
    }
  } catch (error) {
    if (client !== undefined && failed) {
      await finishClient(client, true).catch(() => undefined);
    }
    throw error;
  } finally {
    releaseExport();
  }
}

type FuelSummary = { fuel: string | null; count: number; amount: string; isTotal: boolean };

async function readSummary(
  client: PoolClient,
  where: string,
  params: unknown[],
): Promise<FuelSummary[]> {
  const result = await client.query<{
    fuel: string | null;
    count: number;
    amount: string;
    is_total: number;
  }>(
    `SELECT s.fuel_type::text AS fuel,
            count(s.id)::int AS count,
            trim(to_char(coalesce(sum(s.amount), 0), '${MONEY}')) AS amount,
            grouping(s.fuel_type) AS is_total
     FROM fuel_slips AS s
     WHERE ${where}
     GROUP BY GROUPING SETS ((s.fuel_type), ())`,
    params,
  );
  return result.rows.map((row) => ({
    fuel: row.fuel,
    count: Number(row.count),
    amount: row.amount,
    isTotal: Number(row.is_total) === 1,
  }));
}

/**
 * WHY: the PDF is the period total, not a copy of every slip and not a photograph.
 * Compression is off so the amount stays visible as text. A compressed stream would hide the figure finance has to reconcile.
 */
function writePdf(
  res: Response,
  rows: FuelSummary[],
  filters: SlipFilters,
  stamp: string,
): Promise<void> {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="fuel-slips-${stamp}.pdf"`);
  const doc = new PDFDocument({ size: 'A4', margin: 48, compress: false });
  doc.pipe(res);
  doc.font('Helvetica');
  const total = rows.find((row) => row.isTotal);
  doc.fontSize(16).text('Fuel slip totals');
  doc.moveDown(0.5);
  doc.fontSize(11);
  doc.text(`From ${filters.from ?? 'the start'} to ${filters.to ?? 'the latest'}.`);
  doc.text(`Slips ${total?.count ?? 0}. Amount ${total?.amount ?? '0.00'}.`);
  doc.text(filters.includeVoided ? 'Voided slips are included.' : 'Voided slips are not included.');
  doc.moveDown();
  for (const row of rows) {
    if (row.isTotal) {
      continue;
    }
    doc.text(`${row.fuel ?? 'unassigned'}: ${row.count} slips, ${row.amount}`);
  }
  doc.moveDown();
  doc.text('This file is a totals summary. It does not include slip photographs.');
  doc.end();
  return new Promise((resolve, reject) => {
    doc.on('end', () => resolve());
    doc.on('error', reject);
  });
}

async function auditExport(
  pool: Pool,
  format: string,
  filters: SlipFilters,
  rowCount: number,
  actor: { id: string; role: string },
  trail: AuditTrail,
): Promise<void> {
  const client = await pool.connect();
  try {
    await writeSlipAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'export_created',
      entityId: null,
      before: null,
      after: { format, filters, rowCount },
      reason: null,
      ip: trail.ip,
      userAgent: trail.userAgent,
      requestId: trail.requestId,
    });
  } finally {
    client.release();
  }
}
