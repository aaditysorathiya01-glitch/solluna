// Pure helpers of the Amazon CA files bot (amazon-reports.service.ts), kept free of Nest/config imports for unit tests.
export type Kind = 'MTR_B2B' | 'MTR_B2C' | 'FEE_INVOICE';
export interface FileSpec { kind: Kind; from: string; to: string; documentId?: string; note?: string }
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function amazonFilesFor(period: string): FileSpec[] {
  const y = Number(period.slice(0, 4)), m = Number(period.slice(5, 7));
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return (['MTR_B2B', 'MTR_B2C', 'FEE_INVOICE'] as Kind[]).map((kind) => ({ kind, from: `${period}-01`, to: last }));
}

/** Seller Fee Invoices end dates look like "Mon Nov 30 17:30:00 UTC 2026"; the month is taken in IST. */
export function invoiceMonth(endDate: string): string | null {
  const m = /^\w{3} (\w{3}) (\d{1,2}) (\d{2}:\d{2}:\d{2}) UTC (\d{4})$/.exec(endDate.trim());
  if (!m) return null;
  const mi = SHORT.indexOf(m[1]);
  if (mi < 0) return null;
  const t = Date.parse(`${m[4]}-${String(mi + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}T${m[3]}Z`) + 5.5 * 3_600_000;
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 7);
}
